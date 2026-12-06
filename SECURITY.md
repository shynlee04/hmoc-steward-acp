# Security

## Reporting

Open a private vulnerability report on GitHub (**Security** > **Report a vulnerability**), or open a public issue without reproducing sensitive details. Never include session IDs, API keys, OAuth tokens, or captured wire payloads in public reports.

## Threat model

`hmoc-steward-acp` spawns local ACP subprocesses (`devin acp`, `agy acp` or managed `agy_acp_server.{par,exe}`, `claude-agent-acp`, `cursor-agent acp`, and `copilot --acp` or `@github/copilot-language-server --acp`) and adapts them as OpenCode providers inside OpenCode V2. The following boundaries govern the runtime:

- **Credentials stay with each vendor CLI and host store.** The plugin never reads, copies, or imports vendor Keychain items, SQLite stores, or ambient OAuth tokens. Harness-scoped environment overrides configured through `/acp-harnesses` or Desktop **Settings** > **ACP Harnesses** stay isolated per Harness; reserved host, publishing, and loader/interpreter variables (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BUN_OPTIONS`, `PYTHON*`, `BASH_ENV`, `ENV`, `PATH`, `PATHEXT`, `DEVIN_CLOUD`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `NPM_HMOC_STEWARD_KEY`, `HMOC_PUBLIC_DEPLOY_KEY`, `DOTENV_KEY`, `GLIBC_TUNABLES`, `GCONV_PATH`, `HOSTALIASES`, `ZDOTDIR`, `CDPATH`, `IFS`) are scrubbed from spawned ACP environments, binary probes, and exit diagnostics.
- **Host-mediated permissions and client filesystem containment.** Foreign `session/request_permission` requests flow through OpenCode's permission pipeline, where explicit denies always win and `"once"` approvals never escalate to `"always"`. Client-side file reads and writes validate lexical and `realpath` containment against the workspace root, enforce bounded read limits (`16 MiB`), fail closed without lexical fallback on canonical resolution errors, and re-verify `realpath` containment immediately before writing.
- **Protected reference anchors and containment.** External-path and reference containment checks resolve canonical targets via `realpath` with platform-aware case-folding (macOS and Windows), single-slash `file:/` URI handling, and protected anchors covering Steward account stores, OpenCode configuration and data directories, and sibling CLI credential stores.
- **Loopback MCP bridge isolation.** The local `opencode_subagent` HTTP MCP bridge validates JSON-RPC `2.0` payloads, enforces body size and read timeouts, closes malformed or idle sockets, refuses callbacks when `bridge: false`, and bounds targets to `"self"` or same-provider agents when `bridge` is `"same-provider"` or `"same-provider-auto"`.
- **Subprocess sandboxing belongs to each Harness.** The plugin adds no separate OS sandbox around vendor CLIs; each Harness's own sandbox and global-plus-project permission policy governs its native tools.
- **Non-attested npm release and verified distribution.** `0.7.0` ships to npm as a non-attested release without Sigstore provenance. The public repository at [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) ships the cleaned runtime source, root test suite, CI checks, and end-user documentation, gated by secret scanning before export and in CI.
