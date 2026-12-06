# hmoc-steward-acp

Use Devin, Antigravity, Claude Agent ACP, Cursor, and GitHub Copilot as first-class models in OpenCode.

## Release status

`hmoc-steward-acp` is distributed through npm. The package manifest is `0.7.0`.
The registry is the publication authority, and `CHANGELOG.md` records each
candidate's scope. Publication, engineering verification, and owner acceptance
are separate facts.

The active product exposes Devin, Antigravity, Claude Agent ACP (`claude-acp`),
Cursor (`cursor`), and GitHub Copilot (`github-copilot`, OpenCode provider ID
`github-copilot-acp`) as native OpenCode
providers and models (Freebuff remains quarantined under `legacy/`). Startup
auto-discovery, native language and session hooks, native OpenCode `/connect`
multi-account integration synced with R4 `/acp-harnesses` & Desktop Settings UI,
and the builtin `subagent` tool (with full downstream OpenCode native-provider
adaptability and foreground-subagent prompt queueing) are the active surface. Active
vendor routes use ACP v1. The Phase 2 ACP v2 Preview canonical spine is landed;
Phase 3A–3F cutovers and ADR-014/ADR-015/ADR-016 hardening target OpenCode `2.4.5`.

## How it works

Choose an observed `devin/*`, `antigravity/*`, `claude-acp/*`, `cursor/*`, or
`github-copilot-acp/*` model and an advertised effort in OpenCode. Run a normal
root session, builtin `subagent`, or configured command. OpenCode keeps the
session, history, jobs, and explicit host permission restrictions. Each Harness
keeps its own login, execution, and native global-plus-project permission
hierarchy (for example global Turbo or bypass layered with project-scope rules
in `cwd`), mapped cleanly to OpenCode.

No setup flow, doctor tool, custom delegate tool, or custom session tool is
required. Native TUI (`steward.acp.harnesses` / `/acp-harnesses`) and Desktop GUI (`Settings / ACP Harnesses`)
provider management are optional operator surfaces alongside zero-setup defaults;
vendor installation and sign-in can still need their supported external steps
and your consent.

## Supported workflows

- Discover installed Devin, Antigravity, Claude Agent ACP, Cursor, and GitHub
  Copilot executables and their observed models and efforts without a sentinel turn.
- Select an available Harness model and effort before foreign work starts.
- Run root and child work through native OpenCode surfaces.
- Explain a named refusal without installing, signing in, or substituting a
  different Harness.

Sessions, models, modes, and commands reflect actual Harness support. A
quarantined integration is not an available choice.

## Installation and scope

Install the npm package through OpenCode. See
[Quickstart](docs/quickstart.md) for current instructions.

English documentation is canonical. Vietnamese pages are unmaintained snapshots
and are not kept in sync.

The npm payload contains the runtime and essential guides. Private planning,
research captures, internal agent skills, accounts, and credentials are not
release content. The distributed runtime necessarily contains its shipped
implementation.

## Product promises

- Ask before installing software, authenticating, or expanding permissions.
- Never store credentials as configuration values.
- Refuse unavailable models, efforts, and Harnesses before foreign work starts.
- Preserve session continuity and stored records.
- Report blocked or unknown health honestly.
- Verify the distributed artifact and supported journeys before publication.

See [ROADMAP.md](ROADMAP.md) for milestone order and completion conditions.
