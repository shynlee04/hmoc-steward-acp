# hmoc-steward-acp

**Devin, Antigravity, Claude Agent ACP, Cursor, and GitHub Copilot inside OpenCode.**

This plugin makes Devin (`devin`), Antigravity (`antigravity`), Claude Agent ACP (`claude-acp`), Cursor (`cursor`), and GitHub Copilot ACP (`github-copilot-acp`, Harness id `github-copilot`) first-class OpenCode providers (with Freebuff quarantined). You pick a Harness model like any other model, and OpenCode runs those turns in the foreign agent's own session — with that agent's history, tools and permission policy.

## Install

Documentation for `0.7.0`:

```bash
opencode plugin add hmoc-steward-acp@0.7.0
```

For a project-only install, add the package to the `plugins` array of that project's `opencode.json` and skip the global command. Alternatively, run `npx hmoc-steward-acp` (or `npx hmoc-steward-acp --project .` for project scope, or `npx hmoc-steward-acp --check` to verify prerequisites without writing) to check OpenCode V2 and Harness availability and wire `opencode.json`. Keep your other plugins and settings, and replace an older entry instead of adding a second one.

## Choose a Harness model

Five providers register at plugin load:

| Provider | ACP server | Sign-in |
|---|---|---|
| `devin` | `devin acp`, from the Devin CLI | `devin auth login` |
| `antigravity` | `agy acp` from the Antigravity CLI by default, with verified managed `agy_acp_server.par` (macOS) or `agy_acp_server.exe` (Windows) `1.4.3` fallback when `agy` is absent (Linux offers a `1.5.2` archive-only install without measured member digests; launch an explicit `AGY_ACP_BIN` / `harnesses.antigravity.bin` binary there) | Antigravity CLI sign-in or the ACP server's own `authenticate` flow; the plugin never signs you in |
| `claude-acp` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `claude-agent-acp`, or pinned `npx -y @agentclientprotocol/claude-agent-acp@0.114.0` fallback | `claude auth login` or harness-scoped `ANTHROPIC_API_KEY` |
| `cursor` | Verified local `cursor-agent acp` (`2026.12.02`, `CURSOR_AGENT_BIN`, no unverified auto-download) | `cursor-agent login` or harness-scoped `CURSOR_API_KEY` |
| `github-copilot` | `COPILOT_ACP_BIN`, `copilot --acp`, or pinned `npx` (`@github/copilot@1.0.119`, or `@github/copilot-language-server@1.576.0` with `runtimeVariant: "language-server"`) | GitHub Copilot OAuth or harness-scoped `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

Before the first model prompt, the plugin runs a bounded startup discovery for each Harness. It opens one `session/new`, sends zero `session/prompt` frames, starts no task and no sign-in, and writes `catalog-evidence/<harnessId>` only when the server carries a real model catalog. The published rows are the models and effort variants that server actually advertises.

A selection is `provider/model`, or `provider/model#variant` when that model advertises an effort variant. For example, `devin/swe-2-high#max` on a server that advertises both the model and that effort. Each provider also publishes `nd-delegate`, the **Foreign-default route**: it leaves the concrete model choice to the foreign session and claims nothing about it. When discovery finds no catalog, that route is the only row — an honest "default only" surface, not a guess.

Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip startup discovery for one process.

## Delegate in a child session

There are two ways to use a Harness:

- **Whole session.** Select `devin/<model>`, `antigravity/<model>`, `claude-acp/<model>`, `cursor/<model>`, or `github-copilot-acp/<model>` as the session model in the picker. Every turn in that session is served by that Harness.
- **Child session.** Ask your agent to call the builtin `subagent` tool with `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"` and, when you want a specific model, `model: "devin/<model>#<variant>"`. Pass `background: true` to return immediately; the host notifies you when the child finishes. Pass the returned `sessionID` to continue that same conversation.

The child is a real OpenCode session. Its transcript, tool parts, diffs and permission cards belong to OpenCode; the foreign session stays on the Harness side. Cancelling a turn sends `session/cancel` to the bound Harness session and waits for it to settle.

The builtin `subagent` tool keeps working for ordinary OpenCode agents. The plugin adds the five Harness agents and their models; it does not replace, rename or wrap the host tool.

## Options: executable paths and the bridge

A project can set two optional things per Harness in its own `opencode.json`:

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
          }
        }
      }
    }
  ]
}
```

- `harnesses.<id>.bin` names the ACP server executable. Devin prefers it over `DEVIN_BIN`, then `devin` on `PATH` and home locations. Antigravity resolves `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy` on `PATH` or standard home locations (`~/.local/bin/agy` and Windows equivalents, launching `agy acp` by default), and falls back to the verified managed `agy_acp_server.{par,exe}` (`1.4.3`) only when no explicit override is configured and `agy` is absent; existing pinned bindings keep their recorded `harnessPolicy.acpBinary`. A bare command is resolved on `PATH`; a path must exist and be executable. An explicit override that does not resolve fails alone — the plugin does not fall back to another candidate.
- `bridge` accepts `boolean | "same-provider" | "same-provider-auto"`, defaulting to `true` (cross-provider bridging enabled) when omitted. `"same-provider"` and `"same-provider-auto"` restrict callbacks to `"self"`, the calling Harness, and same-provider OpenCode agents/models; explicit `false` disables the bridge fail-closed as a kill-switch. When active, that Harness's session may call back into OpenCode through the builtin `subagent` tool with the `delegate` capability only. A session at the configured depth bound, or with unreadable parentage, receives no active capability. The grant is minted once per new binding, so toggling the option never rewrites a binding that already exists.

Model and effort are not plugin options. Select them in OpenCode, where the host validates them against the provider catalog. Inside `harnesses.<id>`, `bin`, `bridge`, and `runtimeVariant` are active options; the retired `models` key logs a startup warning and is ignored, legacy `harnesses.claude` warns and maps to `harnesses["claude-acp"]`, while any other unknown key refuses the plugin load by name.

## When something is wrong

Start with the [Support and safety reference](docs/support.md) ([Vietnamese snapshot](docs/support.vi.md)). It lists the common symptoms: a provider that shows only the foreign-default route, a refused executable, an authentication failure, and a plugin that does not load at all.

## Requirements

- **OpenCode V2** on `PATH`, inside the `@opencode/plugin` peer interval `>=2.1.4 <3`. A V1 host cannot load the plugin. The development baseline is OpenCode `2.4.5`; older hosts outside the interval are unsupported, not merely untested.
- **Devin:** the `devin` CLI on `PATH` (or `DEVIN_BIN`, or `harnesses.devin.bin`), signed in with `devin auth login`.
- **Antigravity:** `agy` on `PATH` or standard home locations (`~/.local/bin/agy`, Windows equivalents), which launches `agy acp` by default, or an explicit `AGY_ACP_BIN` / `harnesses.antigravity.bin` override. When no explicit override is configured and `agy` is absent, Steward falls back to the verified managed `agy_acp_server.{par,exe}` (`1.4.3`) install on macOS/Windows (Linux offers `1.5.2` archive-only without measured member digests; configure `AGY_ACP_BIN` or `harnesses.antigravity.bin` there); existing pinned bindings keep their recorded `harnessPolicy.acpBinary`. Each executable has its own version and catalog.

The plugin checks these at load. It does not install a vendor CLI and does not sign you in.

## If the plugin does not load

Record the installed OpenCode version, the plugin version the host selected, and the exact error text before changing anything. Diagnose the artifact the host actually resolved instead of assuming a cache clear or restart is needed.

To turn the plugin off without uninstalling it, disable it by plugin id:

```json
{ "plugins": ["-hivemind-steward-oc-devin"] }
```

## Safety

- Options accept no credentials. Do not paste tokens, keys or passwords into plugin options.
- A foreign permission ask follows your own OpenCode permission rules, and an explicit deny stands. The plugin never widens a permission you set.
- Delegated runs execute the foreign agent's own tools under its own policy. Read [SECURITY.md](SECURITY.md) before you rely on that boundary.

## Guides

- [Quickstart](docs/quickstart.md) ([Vietnamese snapshot](docs/quickstart.vi.md)) — first Harness turn, step by step
- [Operations](docs/operations.md) ([Vietnamese snapshot](docs/operations.vi.md)) — startup discovery, model selection, child sessions, permissions
- [Support](docs/support.md) ([Vietnamese snapshot](docs/support.vi.md)) — failures, authentication, recovery, platform limits

This package is distributed through npm. The GitHub repository is the project page and documentation source, not an installation channel.

## Vietnamese documentation snapshots

English is canonical. These Vietnamese pages are unmaintained snapshots from the documentation split and are not kept in sync:

- [Quickstart Vietnamese snapshot](./docs/quickstart.vi.md)
- [Operations Vietnamese snapshot](./docs/operations.vi.md)
- [Support Vietnamese snapshot](./docs/support.vi.md)

The repository also carries a Vietnamese README snapshot at `docs/vi/README.md`. It is repository-only: it is not part of the npm package or the public documentation repository, and it is not kept in sync.

## Support the project

The plugin is free to install and use. Nothing here unlocks features; these links are optional.

**Free credits and coding plans (referral links)**

- Freebuff — free coding agent with daily credits: [freebuff.com/?ref=…](https://freebuff.com/?ref=ref-6c980d54-a29a-4270-a160-35f13e62a2ff)
- Zap GLM — GLM coding subscription: [z.ai/subscribe?ic=…](https://z.ai/subscribe?ic=LTWUT4H2RS)

**Donate**

- Ko-fi: [ko-fi.com/shynlee04](https://ko-fi.com/shynlee04)
- Buy Me a Coffee: [buymeacoffee.com/shynlee04l](https://buymeacoffee.com/shynlee04l)

**Watch**

- Video: [youtu.be/tgTFweV7bLo](https://youtu.be/tgTFweV7bLo)
- Channel: [youtube.com/@Elecosys](https://www.youtube.com/@Elecosys)

Project page: [hivemind-portal.vercel.app](https://hivemind-portal.vercel.app/vi)

Referral links and donations never affect what the plugin does. Referral sign-ups benefit the author; the plugin works the same without them.
