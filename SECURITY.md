# Security

## Reporting

Open a private report via GitHub → Security → "Report a vulnerability", or file
a public issue without reproducing sensitive details. Do not post session IDs,
tokens, or captured wire data in reports.

## Threat model

This plugin spawns local ACP subprocesses (`devin acp`, `agy acp` / managed
`agy_acp_server.{par,exe}`, `claude-agent-acp`, `cursor-agent acp`, and
`copilot --acp` / `@github/copilot-language-server --acp`) and adapts them as
OpenCode providers inside OpenCode V2. Trust boundaries that matter:

- **Credentials stay with each vendor CLI and host store.** The plugin never
  reads, copies, or imports vendor Keychain items, SQLite stores, or ambient
  OAuth tokens. Optional harness-scoped environment overrides configured through
  provider settings stay isolated per Harness; reserved host, publishing, and
  loader/interpreter variables (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BUN_OPTIONS`,
  `PYTHON*`, `BASH_ENV`, `ENV`, `PATH`, `DEVIN_CLOUD`, `NPM_TOKEN`,
  `NODE_AUTH_TOKEN`) are scrubbed from spawned environments and exit
  diagnostics.
- **Host-mediated permissions and client-fs TOCTOU containment.** Foreign
  `session/request_permission` asks are mediated through OpenCode's own
  permission pipeline (`ctx.permission.assert`), where configured denies always
  win and `"once"` asks never escalate to `"always"`. Client-side file reads and
  writes validate lexical and `realpath` containment against the workspace root,
  enforce bounded read limits, fail closed without lexical fallback on canonical
  resolution errors, and re-verify `realpath` containment inside the serialized
  write queue immediately before writing.
- **Protected reference anchors and containment.** Reference-reader and
  external-path containment checks resolve canonical targets via `realpath`
  with platform-aware case-folding (macOS and Windows), single-slash `file:/`
  URI parsing, and protected anchors covering Steward secret/account stores,
  OpenCode configuration/data directories, and sibling CLI credential stores.
- **Subprocess sandboxing belongs to each Harness.** The plugin does not add a
  separate OS sandbox around vendor CLIs; each Harness's own sandbox and
  permission model governs its native tools.
- **Non-attested npm release and filtered docs-only public mirror.** `0.7.0` is
  published to npm as a non-attested release (without Sigstore provenance;
  engineering verification and owner UAT remain separate). The public GitHub
  repository is a filtered docs-only mirror governed by `.publicignore`; test
  fixtures are scripted or authored, and the secret-leak gate runs in CI on
  every export.
