# Security Policy

This onboarding skill ships with [`hmoc-steward-acp`](https://github.com/shynlee04/hmoc-steward-acp) and follows the repository's top-level security policy ([`../../SECURITY.md`](../../SECURITY.md)).

## Reporting a Vulnerability

Open a private security advisory on GitHub at [github.com/shynlee04/hmoc-steward-acp/security/advisories](https://github.com/shynlee04/hmoc-steward-acp/security/advisories). Do not include API keys, OAuth tokens, session transcripts, or raw credentials in public issues or pull requests.

## Scope & Safe Usage

- Commands documented in [`SKILL.md`](./SKILL.md) inspect prerequisites read-only (`node bin/hmoc-steward-acp.mjs --check`, `node bin/hmoc-steward-acp.mjs --diagnostics`, or `npx hmoc-steward-acp --check` / `--diagnostics` after verifying the live npm version) before modifying `opencode.json`.
- Never write raw API keys, tokens, or passwords into `opencode.json`.
- Supported releases and threat-model boundaries are maintained in [`../../SECURITY.md`](../../SECURITY.md).
