# Roadmap

User-facing milestones for `hmoc-steward-acp`. These are planned outcomes, not
released feature claims or promised dates. See [PROJECT.md](PROJECT.md) for the
product vision and installation overview.

## Current implementation order

Devin, Antigravity, Claude Agent ACP (`claude-acp`), Cursor (`cursor`), and GitHub
Copilot (`github-copilot`) are active runtime integrations. Freebuff remains
quarantined under `legacy/`. OpenCode owns root and child sessions, history,
jobs, and permission decisions. No init or doctor step is required.

1. **Finish surface quarantine (Done).** Frozen Freebuff and non-MVP setup,
   doctor, custom-delegation, and legacy-policy surfaces live under `legacy/`
   with zero active imports.
2. **Build the shared internal protocol contract (Done).** `src/protocol/` and
   `src/core/harness-contract.ts` standardize internal session and event
   handling on ACP v2 Preview while isolating ACP v1 at the wire edge.
3. **Cut over Devin, then Antigravity (Focused verified; UAT pending).**
   Both Harnesses run on the shared canonical contract with Harness-owned
   global-plus-project permissions, the legacy monolith is deleted, and Phase
   3D remediation on OpenCode `2.4.5` is engineering-verified pending owner UAT.
4. **R1–R5 Multi-Harness, Continuity & Provider UI Convergence (Focused verified; UAT pending).**
   Devin aligns onto the Antigravity backbone; `claude-acp`, `cursor`, and
   `github-copilot` (`github-copilot-acp`) run on `src/harnesses/registry.ts`;
   `VJ-1` through `VJ-8` fixture coverage, cross-provider bridge defaults,
   context/compaction/steer hardening, and `/acp-harnesses` TUI/GUI provider
   management UI are focused-verified pending owner UAT.
5. **OpenCode `2.4.5` Host Alignment, `ADR-016` Continuity & `0.7.0` Hardening (Active).**
   Align cold-load config reassertion, post-admit user steering, bidirectional
   `build <-> plan` mode sync, barrier-aware compaction rotation (`ADR-016`),
   defect-free `prompt`-hook ownership, 5-harness dialect/auth/watcher hardening,
   scoped loopback `opencode_subagent` MCP bridge, `@agentclientprotocol/sdk@2.12.0`
   alignment, security/containment hardening, and cross-OS/Node.js portability on
   OpenCode `2.4.5` (`0.7.0` release candidate; interactive owner UAT pending).

ACP v1 remains the active wire protocol. Live ACP v2 activation requires exact
peer negotiation, root and child sessions, same-session continuation, host
allow/deny handling, and independent containment evidence.

## Milestones

| Order | Milestone | User outcome | Completion condition |
|---|---|---|---|
| 0 | Safe release baseline | Options affect the intended session, cancellation stops work, and installation choices are clear. | Session-switch and cancellation regressions are verified. The public package name preserves saved settings and continuity. |
| 1 | Native Devin and Antigravity | Pick a model and effort in OpenCode, run root and child sessions, and keep native history and continuity. | Both Harnesses use the shared internal contract. Journeys `VJ-1` through `VJ-8` pass on fixtures and the installed host in TUI and GUI. No init or doctor prerequisite remains. |
| 2 | npm distribution | Install the supported package from npm through OpenCode. | The frozen tarball, registry version, and public documentation are verified. Private files and credentials stay excluded. |
| 3 | Claude Agent ACP (`claude-acp`) | Use `@agentclientprotocol/claude-agent-acp` as a native OpenCode provider and model. | Discovery, `Agent`/`Task` subagent correlation, permissions, cancellation, continuation, and failure reporting pass fixture and installed-host verification. |
| 4 | Cursor (`cursor`) & GitHub Copilot (`github-copilot`) | Use Cursor and GitHub Copilot (`cli` + `language-server`) through the same native path. | Both providers meet the same user-facing acceptance conditions and security/integrity verification (`CS-SEC-03`). |

Claude Code and Cursor require separate authorization after the Devin and
Antigravity baseline. Models, commands, and sessions appear only when the
integration reports them. Every milestone requires owner acceptance.

## Release verification

- A first-time user sees each installed supported Harness as a native provider
  and model without running init or doctor.
- English and Vietnamese prompts reach the intended workflow through native
  OpenCode surfaces.
- Model and effort choices come from observed capabilities, never fabrication.
- Missing binaries, unsupported optional features, and sign-in requirements
  produce an honest next step.
- Native turns cover start, continuation, cancellation, error reporting, and
  supported permission behavior.
- Fixture checks and installed-host checks are reported separately.
- Updates preserve saved bindings and existing session ownership.
- The npm package contains documented runtime guides and excludes private
  planning, account captures, internal tooling, and credentials.

## Scope boundaries

This project does not include a public contribution workflow, a standalone
control application, or automatic performance-based routing. Explicit model
selection and configured priority decide where work runs. GitHub is the front
page and documentation channel. npm is the installation channel.
