# Changelog

## 0.10.0 — 2026-12-26

Re-entrant OpenCode host tool execution, focused default provider catalog with
opt-in compatibility adapters, GitHub Copilot CLI alignment, sealed
managed-binary integrity checks, and internal architecture cleanup on OpenCode
`v2.6.7`.

### Added

- **Re-entrant OpenCode host tool execution:** External ACP sessions on
  supported providers (`devin`, `antigravity`, `cursor`) can invoke eligible
  OpenCode host tools (`execute` in Code Mode, `question`, `skill`, and
  compatible custom plugin tools) alongside wake-first `opencode_subagent` and
  `opencode_subagent_cancel` over the local session bridge. Host tool calls
  preserve OpenCode permissions, mid-turn cancellation teardown, faithful
  tool-error propagation, and clean transcript rendering without duplicate
  observation cards.
  - **Tool scope boundary:** Vendor-owned built-in filesystem and shell tools
    (`read`, `edit`, `write`, `shell`) continue to execute inside each vendor
    CLI outside OpenCode's host tool and shell hooks.
- **Opt-in compatibility adapters for Claude Agent ACP and GitHub Copilot:**
  Devin (`devin`), Antigravity (`antigravity`), and Cursor / Grok Build
  (`cursor`) register by default, while Claude Agent ACP (`claude-acp`) and
  GitHub Copilot (`github-copilot-acp`) move to opt-in compatibility adapters
  to prevent duplicate model pickers and sign-in entries when using OpenCode's
  built-in Claude and GitHub Copilot providers. Activate or deactivate them via
  `harnesses.<id>.optIn` (`true` / `false`) in `opencode.json(c)` or live in
  `/acp-harnesses` (shown with `[OFF · compat]` when inactive). Existing users
  with saved credentials, binary overrides, environment overrides, or agent
  references keep their compatibility adapters active automatically unless they
  explicitly set `"optIn": false`.

### Changed

- **GitHub Copilot CLI alignment:** Standardized GitHub Copilot on the single
  `@github/copilot --acp` CLI path. Deprecated `runtimeVariant` entries in
  `opencode.json(c)` emit an actionable warning and fall back to
  `@github/copilot --acp`. Unreachable runtime self-update and add actions are
  retired from the provider management UI.
- **Redesigned Quick Install and onboarding docs:** Streamlined `README.md` and
  localized onboarding guides around the fastest setup paths — a 1-paste
  AI-assistant prompt, 1-line npm install, 1-command cross-OS GitHub bootstrap
  (with optional `--configure`), and a 30-second first-turn guide — while
  folding manual clone-and-build, read-only diagnostics, and environment rules
  into collapsible sections.
- **Internal architecture cleanup:** Eliminated runtime import cycles and
  removed dormant internal protocol and filesystem scaffolding.

### Fixed

- **Antigravity tool-card deduplication:** Suppressed synthetic `toolSummary`
  observation duplicates on Antigravity bridged host-tool turns so transcripts
  render clean single tool cards.
- **Mid-turn cancellation and compatibility-adapter teardown:** Hardened
  bridged-tool cancellation settlement and runtime lifecycle teardown when a
  compatibility adapter (`claude-acp` or `github-copilot-acp`) is disabled live,
  preventing leaked bridges or orphaned child state.
- **Guided `--configure` compatibility opt-in, `--reset` repair, and `~` path
  expansion:** Added interactive compatibility-adapter opt-in toggling and
  `--configure --reset` state repair (safely clearing saved opt-in and binary
  overrides), and expanded leading `~` home paths cleanly in custom binary
  overrides and `--project` arguments.

### Security

- **Managed-binary Extract-and-Seal groundwork (staged for `1.6.2`):** Lands the
  repo-pinned `acp-registry@v2026.12.25-d934b25` manifest, launch-time
  Extract-and-Seal receipt verification (with cached file digest checks and raw
  Windows binary SHA-256 equality), and staged pure-Node extractors while
  holding runtime `antigravity-acp@1.6.2` auto-download activation (keeping
  managed `1.4.3` `agy_acp_server.par` / `.exe` as the active managed fallback)
  until separate live `VJ-1..VJ-9` qualification completes.

## 0.9.2 — 2026-12-25

Security, permission containment, subscription-first auth/billing clarity, and
installer/UI diagnostic parity patch on OpenCode `v2.6.7`. Unifies dialect
permission spellings and neutral core catalog types, closes `CS-SEC-01` spawn
environment and `CS-SEC-02` patch/MCP containment gaps, removes raw role
baseline text from divergence journals, and surfaces honest billing modes and
binary provenance across RPC, TUI, Desktop GUI, doctor, and installer CLI.
Automated Tiers 1 through 3 environment verification targets OpenCode `2.6.7`;
owner interactive Tier 4 UAT remains pending.

### Security

- **Subscription-first spawn environment scrubbing (`CS-SEC-01`):** Scrubs
  ambient credentials (`*_API_KEY`, `*_TOKEN`, `*_CREDENTIALS?`, `GH_TOKEN`,
  `GITHUB_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`, `ANTHROPIC_AUTH_TOKEN`,
  `CLAUDE_CODE_OAUTH_TOKEN`) and cloud-billing routing switches (`AWS_*`,
  `CLAUDE_CODE_USE_*`, `ANTHROPIC_{BEDROCK,VERTEX,FOUNDRY}_*`,
  `ANTHROPIC_{BASE_URL,CUSTOM_HEADERS}`, `CLOUD_ML_REGION`,
  `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_CLOUD_{PROJECT,LOCATION}`,
  `GOOGLE_GEMINI_BASE_URL`) case-insensitively on default and isolated account
  routes while preserving explicit `extraEnv` pass-through. Removes the `ND_*`
  secret-family bypass, blocks `NPM_CONFIG_*` reserved env overrides, and
  threads `platform` through `bindExplicitSpawnEnv`.
- **Unified permission spellings, MCP containment, and patch parsing (`CS-SEC-02`):**
  Consolidates `permissionSpellings` on `WireDialect` via
  `permissionSpellingsOf` (retaining baseline `target_file`, `targetFile`,
  `absolute_path`, `Paths`, `Url`/`URL`/`Uri` across all five harnesses and
  `standardDialect`), normalizes MCP path/URI keys case-insensitively, blocks
  `title`-to-MCP/role hijacking in `permission-gates.ts` and Cursor dialect,
  rejects conflicting MCP wrapper aliases, and extracts `src/core/permission-patch.ts`
  for `diff --git` (failing closed on multi-`b/` delimiters), `rename`/`copy`,
  GNU timestamps, Devin `raw_patch`, and Copilot `input` patch paths while
  scoping `apply_patch` and counted unified-diff hunk bodies cleanly.
- **Role-baseline divergence redaction:** Replaces raw assembled role prompt
  text in `role-baseline-diverged` diagnostic events with SHA-256 hex digest
  (`stampedBaselineDigest`) and character count (`stampedBaselineChars`).
- **Installer local-spec traversal hardening:** Canonicalizes entry-file plugin
  specs via `realpathSync`, stops upward `package.json` lookup at
  `node_modules`, rejects symlinked or escaping `package.json` targets, guards
  malformed `file://` URIs, and isolates `--spec` matching from
  `missingLocalSpecs` reporting.

### Fixed

- **Auth, billing-mode, and `/connect` clarity across all five harnesses:**
  Preserves Devin's live `WINDSURF_API_KEY` wire contract with alias fallback
  and multi-key cleanup across `WINDSURF_API_KEY` and `DEVIN_API_KEY`; resolves
  Cursor API keys binary-aware (`XAI_API_KEY` for `grok`/`agent-host` vs
  `CURSOR_API_KEY` for `cursor-agent`); sets `CLAUDE_CODE_ENTRYPOINT=opencode`
  on Claude Agent ACP; removes dead ambient `type: "env"` `/connect`
  registration; and surfaces honest `billingMode` (`cli-session`, `api-key`,
  `plan-token`, `unknown`), `signInGuidance`, and `authMethodOptions` across
  RPC, TUI `/acp-harnesses`, Desktop GUI, and `hmoc_steward_doctor`.
- **Diagnostic truth across RPC, GUI, doctor, and CLI:** Derives
  `effectiveBinPath` and `acpBinarySource` from one precedence-ordered candidate
  list across global and project scopes; fixes Desktop GUI `/acp-harnesses`
  registration on pre-2.6.0 hosts without `AddSettingsPage`; treats
  `declarativeBinaryPath` as configured in UI formatting; surfaces failed/pending
  active account labels, older CLI upgrade advice, and balanced summary counts
  in `doctor-report.ts`; and reports `runtimeVariantConflicts` and
  `missingLocalSpecs` in installer `--diagnostics`.

### Changed

- **Neutral core cleanup:** Eliminates the last two grandfathered `src/core/`
  v1-wire imports via `src/core/catalog-types.ts`, deduplicates Windows AppData
  environment helpers into `src/cross-os-platform.mjs`, removes dead
  `WireDialect.envPreserve`, and extracts `src/delegation/provider-rpc-summary.ts`
  and `src/protocol/provider-rpc-types.ts`.

## 0.9.1 — 2026-12-25

Patch release superseding the GitHub-only `v0.9.0` tag. Hardens harness
runtime boundaries, warm plugin snapshot reloads, cancellation evidence
retention, CLI prerequisite and diagnostic reporting, GitHub-first end-user
onboarding guidance, and sharded CI/verification workflows across all five
active Harnesses on OpenCode `v2.6.7`. Published npm releases are non-attested
(verify the live npm version via `npm view hmoc-steward-acp version` before
installing from npm). Automated Tiers 1 through 3 environment verification
passed; owner interactive Tier 4 UAT remains pending.

### Added

- **One-command GitHub bootstrap scripts and guided `--configure` setup:**
  Added `scripts/install.sh` (macOS/Linux) and `scripts/install.ps1` (Windows
  PowerShell) to clone or update, build `dist/tui.js`, and wire the canonical
  local checkout path into OpenCode V2 without touching `opencode.json` on
  dirty checkouts or build failures, plus an opt-in interactive `--configure`
  wizard in `bin/hmoc-steward-acp.mjs` for scope, bridge isolation, deny
  policy, runtime variants, and binary overrides.
- **GitHub-first installation with live-verified npm option:** Prioritizes
  cloning and building from `https://github.com/shynlee04/hmoc-steward-acp.git`
  with `node bin/hmoc-steward-acp.mjs`, uses a dynamic live npm badge, and
  keeps unpinned `npx hmoc-steward-acp` / `opencode plugin add hmoc-steward-acp`
  secondary with an explicit live-npm check so docs never advertise an
  unpublished npm version.
- **Installer target-config reporting and canonical provider projection:**
  `hmoc-steward-acp --check` and `--diagnostics` now report the resolved
  target OpenCode configuration path (`targetConfig`) for both global and
  project scopes, project canonical OpenCode provider IDs
  (`github-copilot-acp`) in post-install guidance, and emit the pinned
  `@github/copilot-language-server@1.582.0` runner fallback when
  `runtimeVariant: "language-server"` is configured.
- **Opt-in installed-host verification suite:** Added public-safe opt-in
  installed OpenCode `2.6.7` journey tests (`test/uat-installed-host.test.ts`)
  covering five-provider startup, effort facets, bridge exposure, restart and
  compaction continuity, permissions, and zero-prompt direct `agy acp`
  handshakes without altering default `bun test`.

### Changed

- **Unified Harness adapter structure and standalone `agy 1.6.4` alignment:**
  Consolidated per-Harness adapter boundaries across Devin, Antigravity,
  Claude Agent ACP, Cursor / Grok Build, and GitHub Copilot, enforced strict
  ACP `initialize` capability qualification and tool-fact ownership, aligned
  baseline verification to standalone `agy 1.6.4`, and documented the single
  canonical five-vendor prerequisite and official sign-in table with `Node >= 22`
  requirements and work-identity guidance.

### Fixed

- **Warm plugin snapshot reload and cancellation continuity:** Upgraded
  process-scoped ownership registries before admitting turns after a live
  watched plugin switch, preserved subagent bridge evidence when a reader
  cancels mid-turn, flushed unsettled tool results before terminal turn errors,
  and tightened non-auto mode transition and restart recovery across all five
  providers.

## 0.9.0 — 2026-12-24

*(Tagged on private and public GitHub mirrors and superseded by `0.9.1` prior to npm publication.)*

Minor release unifying the plugin registration ID (`hmoc-steward-acp`), aligning
with OpenCode `v2.6.7` and Psychoscript Desktop GUI, switching the loopback
subagent bridge to a wake-first pooled listener, adding strictly read-only
in-session onboarding and diagnostics, and hardening session continuity,
permissions, and cross-OS compatibility across all five active Harnesses.
Distributed from GitHub (tag `v0.9.0`); owner installed-host UAT remains pending.

### Breaking Changes & Upgrade Notes

- **Unified plugin registration ID (`hmoc-steward-acp`) and one-time OpenCode KV
  namespace cutover:** Unified the plugin registration ID across server, TUI,
  Desktop GUI (`gui/plugin.toml`), installer, and on-disk data directories
  (`<dataDir>/hmoc-steward-acp/`). Legacy `"-hivemind-steward-oc-devin"` disable
  selectors continue to disable the plugin with a deprecation warning, while
  `"-hmoc-steward-acp"` is now canonical.
  - **On-disk data migrates automatically (idempotent, copy-if-missing):** On
    first startup, allowlisted regular files under
    `<dataDir>/hivemind-steward-oc-devin/` (`provider-secrets.json`,
    `accounts/`, `antigravity-acp/`, `owned-processes/`) are copied to
    `<dataDir>/hmoc-steward-acp/` with private `0700`/`0600` modes, symlink
    refusal, and a `.migrated-from-legacy-v1.json` receipt. The legacy
    directory is left intact on disk, and both roots stay protected as
    permission anchors.
  - **OpenCode plugin KV storage starts fresh under the new plugin ID:**
    Because OpenCode scopes plugin KV storage by plugin ID, declarative
    `opencode.json` / `opencode.jsonc` options (which now take per-field
    precedence over KV overrides) and OpenCode `/connect` accounts carry over
    automatically. State stored solely in plugin KV resets cleanly under
    `hmoc-steward-acp`: active pre-`0.9.0` session bindings start fresh
    trajectories from OpenCode's transcript history, cached model catalogs
    repopulate automatically on startup discovery, and UI-only `/acp-harnesses`
    overrides, saved granular permission denies, and Steward-local KV account
    index metadata start fresh (copied on-disk account directories and secrets
    remain intact).
- **Psychoscript Desktop GUI (`./gui-experimental`) requires OpenCode
  `>= 2.6.0`:** Migrated `./gui-experimental` from the retired Electron Solid
  bundle to Psychoscript `gui/plugin.toml` (`contract = "1.22"`, `gui/init.ts`,
  `gui/tsconfig.json`). Server and TUI remain compatible across OpenCode V2
  `>=2.1.4 <3`.
- **Plain permission rejections no longer auto-persist by default:** Changed the
  default `granularDenyPolicy` to `"explicit-only"` so declining a single prompt
  no longer writes a permanent deny rule silently. Users who want plain
  rejections persisted can opt in via
  `"granularDenyPolicy": "persist-plain-reject"` in `opencode.json`.
- **Retired `opencode_subagent_wait` MCP bridge tool:** Replaced synchronous
  polling/wait calls on the loopback MCP bridge with wake-first async
  `opencode_subagent` and explicit `opencode_subagent_cancel`.

### Added

- **Wake-first pooled loopback MCP bridge:** Consolidated per-session bridge
  listeners onto a single shared `127.0.0.1` loopback HTTP server supporting
  `50+` concurrent routes with per-route bearer tokens, loopback `Host`/`Origin`
  and `application/json` checks, atomic direct-child lineage validation on
  `opencode_subagent_cancel` (interrupting running children only), ACP-aware
  subagent activity telemetry, profile-driven eager-load MCP metadata, and safe
  hot-reload handler refresh and draining.
- **Native read-only onboarding and diagnostics:** Registered optional,
  zero-mutation in-session surfaces when supported by the host: the pre-loaded
  `hmoc-steward-acp-onboarding` skill (`autoinvoke: false`), the
  `hmoc_steward_doctor` tool (immediate redacted JSON report), and the
  `/acp-doctor [harness]` command (bounded redacted summary plus `resume: false`
  Markdown context), alongside CLI `node bin/hmoc-steward-acp.mjs --diagnostics`.
- **Advertised ACP `session/fork`, usage reporting, and non-quadratic
  compaction:** Added per-step context-fill usage reporting with truthful
  `limit.{context,output}`, linear-time compaction folding with a direct-child
  lineage index, double-Esc abort settlement with `AbortSignal` threading,
  advertised ACP `session/fork` support with fork notices, readable
  cross-provider tool replay, and redacted bounded resource/link observation
  blocks.
- **Honest Google AI Ultra (`google-ai-plan`) vs Antigravity ACP documentation
  and zero-spend public CI hygiene:** Added factual bilingual comparison tables
  linking primary OpenCode and Antigravity documentation, verified workflow
  support anchors, and public nightly drift and issue-triage checks requiring
  zero paid model spend.
- **Incremental verification engine and release evidence hardening:** Added
  `bun run verify --changed --resume` with Git-aware affected-check planning,
  transitive import-graph selection, content-addressed receipts and
  verification locks with explicit invalidation reasons, dependency alignment
  checks, and single-pass `--release` verification. Added content-addressed
  caches for dependency snapshots, publisher evidence, and scanner receipts, a
  reusable verified-release validator with dry-run `--verified-dir` preview
  reuse, and release manifests that bind toolchain versions and verifier,
  candidate-input, and evidence digests.

### Changed

- **OpenCode `v2.6.7` and Harness baseline alignment:** Aligned development and
  verification baselines to OpenCode `v2.6.7` (`@opencode/plugin@2.6.7`,
  `@opentui/*@0.9.18`, `@agentclientprotocol/sdk@2.15.0`, Bun `1.5.0`), pinned
  Devin `3000.17.27`, verified standalone `agy` `1.6.3` (with the managed
  `agy_acp_server` `1.4.3` fallback unchanged), unified Cursor / Grok Build
  `2026.12.10` (`agent-host` `2.0.25`),
  `@agentclientprotocol/claude-agent-acp@0.118.1`, `@github/copilot@1.0.129`,
  and `@github/copilot-language-server@1.582.0`, and refreshed cross-OS version
  posture classification so strictly newer supported OpenCode V2 hosts warn and
  proceed via capability-first admission.
- **Cleaner model picker and declarative config precedence:** Removed legacy
  picker suffixes, deprecated `nd-delegate` from pickers when live concrete
  models are published while keeping sole **Auto / Account default** active,
  and enforced per-field `opencode.json(c)` precedence over stale KV overrides
  with fingerprint invalidation.
- **Cross-Harness permission and upgrade hardening:** Consolidated declarative
  five-Harness permission selection and live confirmation before prompting,
  exempted active host-bridged `subagent` calls while failing closed on
  unproven auto-bridge, preserved frozen child ceilings on same-agent pure
  loosening while stopping mixed or cross-agent broadening, and requalified
  governed artifact upgrades across continuation and fork while refusing swaps,
  downgrades, and lost capabilities.

### Fixed

- **Prompt queueing:** Prompts sent while a reply streams now wait for the
  turn to finish. Explicitly choosing Steer on a queued prompt interrupts
  the active turn. Background sessions keep running and no longer make an
  idle parent appear busy. Turn state survives plugin reloads and provider switches.
- **Continuity across compaction, `/goal` synthetics, cancellation, and
  reloads:** Delivered verified `/goal` synthetic rows once across completed
  compaction barriers and host restarts without resurrecting folded or
  post-token cancelled inputs, stabilized Antigravity child continuation across
  steering and shell settlement, and preserved live ACP session bindings and
  eviction ownership across snapshot reloads and config writes.
- **Proven mode restoration and replay isolation:** Restored session execution
  mode only from proven state, retained fork and prior-mode evidence across
  admission and retries, preserved inherited session boundaries during
  continuation, and kept pre-aborted replays from consuming another turn's
  lease.
- **Fail-closed release verification and export integrity:** Hardened release
  checks against skipped mandatory gates, failed or unbound evidence, verifier
  drift, duplicate archive entries, non-hermetic receipt reuse, symlinked cache
  paths, and hoisted or nested lockfile dependency drift, while preserving
  executable Git file modes under restrictive export umasks.

## 0.8.1 — 2026-12-14

Patch release eliminating false interruptions of long-running subagents across
all five active Harnesses and preserving in-flight sessions across plugin
hot-reloads. Published to npm without Sigstore provenance attestation.

### Fixed

- **Long-running subagent resilience across all five Harnesses:** Separated
  HTTP transport disconnection and wait-slice handoffs from explicit user
  cancellation on the per-session loopback MCP bridge so upstream Harness MCP
  client timeouts (such as Antigravity's 3-minute tool deadline or the 60-second
  MCP SDK default) no longer abort or interrupt active OpenCode subagents while
  they are thinking, reading files, or awaiting long-running background shell
  commands. Short synchronous delegations still finish in one call, while longer
  active runs return a non-error `running` status with live activity telemetry
  (`phase`, `activeTools`, `stepCount`, `elapsedSeconds`, and
  `lastActivitySecondsAgo`) and can be awaited, inspected, or explicitly
  cancelled through the companion `opencode_subagent_wait` bridge tool (single
  or up to 32 parallel direct children with strict parent-lineage checks and
  SSE progress notifications).
- **Accurate status on continued child turns:** Guarded child activity
  inspection against stale outcomes retained from earlier turns so continued
  subagents stay `running` until their active turn actually finishes.
- **Zero spurious ambient-MCP permission prompts on Steward's own bridge:**
  Recognized Steward's active per-session `opencode-bridge` tools as host-owned
  while keeping disabled bridges (`bridge: false`), unrelated tools on colliding
  MCP server names, and other unlisted ambient MCP servers fail-closed.
- **Foreground queueing, background tracking, and driver retirement safety:**
  Kept detached-but-running foreground subagents protected from Enter-steer
  preemption and engine auth-recycling until they settle, and tracked
  `background: true` children accurately so background delegations do not
  unnecessarily queue user prompts.
- **Mid-turn plugin hot-reload continuity:** Shared process-scoped dispatch,
  runtime, permission-staging, and session-ownership registries across snapshot
  reloads and re-armed permission evaluation custody when a replacement plugin
  snapshot mounts so active turns, live foreign subagent replays, steering,
  compaction sync, and permission approvals keep working uninterrupted.

## 0.8.0 — 2026-12-13

*(Tagged on private and public mirrors and superseded by `0.8.1` prior to npm publication.)*

Minor release hardening security boundaries, cross-Harness parity, TUI/GUI
provider management, OpenCode `2.5.1` / `agy 1.5.30` alignment, and release
verification lockstep across all five active providers.

### Breaking Changes

- **Primary plugin factory export renamed to `createStewardAcpPlugin`:**
  Replaced the legacy `createDevinPlugin` factory export with
  `createStewardAcpPlugin` as the primary server export while keeping the
  plugin registration ID (`hivemind-steward-oc-devin`) and all provider IDs
  frozen for seamless upgrades and existing `opencode.json` configurations.

### Changed

- **OpenCode `2.5.1` and `agy 1.5.30` baseline alignment:** Aligned plugin
  runtime and UI builds to `@opencode/plugin@2.5.1`, `@opencode/client@2.5.1`,
  `@opencode/theme@2.5.1`, `@opentui/*@0.9.13`, `@agentclientprotocol/sdk@2.13.2`,
  and standalone `agy 1.5.30`, and migrated server-to-TUI RPC wiring onto the
  official `@opencode/plugin/rpc` seam.
- **Cross-Harness credential isolation and ACP trust boundaries:** Stripped
  ambient vendor credential variables from isolated account launches, blocked
  publishing secrets and loader-injection environment variables from ACP
  subprocesses, enforced strict canonical `realpath` workspace containment
  without lexical fallback on client filesystem reads and writes, tightened
  protected reference anchors (with macOS/Windows case-folding and `file:/`
  normalization), and verified credentials directly against each Harness's
  intended launch pipeline.
- **Consistent permissions, multi-account isolation, and MCP bridge hardening:**
  Unified permission evaluation and error classification across Devin,
  Antigravity, Claude Agent ACP, Cursor / Grok Build, and GitHub Copilot;
  hardened multi-account slot isolation, usage telemetry, prompt handling, and
  setup option validation; and upgraded the loopback `opencode_subagent` MCP
  bridge with SSE support, `same-provider-auto` routing, strict JSON-RPC `2.0`
  validation, body-size bounds, and idle/read timeouts.
- **Explicit text-only multimodal boundary:** Declared text-only prompt
  handling clearly across providers, pruned inert multimodal capability flags,
  and returned explicit diagnostics when unsupported non-text attachments are
  supplied.
- **TUI and Desktop GUI provider management parity:** Gated unwired provider UI
  actions across TUI and Desktop GUI surfaces, aligned TUI/GUI parity in the
  `/acp-harnesses` management panel, and removed the no-op enterprise OAuth
  option.
- **Public repository, CI, and mechanical release lockstep:** Expanded public
  mirror and sharded cross-OS CI verification to full root test suite coverage,
  SHA-pinned all GitHub Actions workflow dependencies, and added fail-closed
  release gates enforcing monotonic version bumps, public mirror tag parity,
  automated GitHub Release creation and readback, and clean npm dist-tag
  hygiene.

### Removed

- **Retired dead code and legacy carrier shims:** Removed unused internal
  compatibility wrappers, dead Freebuff carrier branches from active runtime
  seams, and the deprecated `createDevinPlugin` server factory export.

## 0.7.5 — 2026-12-09

Patch release aligning **OpenCode `2.5.0`**, **Agy `1.5.26`**, and
**`@agentclientprotocol/sdk@2.13.2`** while completing cross-Harness hardening
and regression coverage across all five active providers. Published to npm
without Sigstore provenance attestation.

### Changed

- **OpenCode `2.5.0` baseline alignment:** Verified `@opencode/plugin@2.5.0`,
  `@opencode/client@2.5.0`, `@opencode/theme@2.5.0`, `@opentui/*@0.9.13`, and
  `@agentclientprotocol/sdk@2.13.2` compatibility with zero Promise, provider, or
  permission contract regressions.
- **Profile-owned authentication consolidation and isolated vendor sign-out:**
  Moved sign-in commands, sign-out actions, labels, API-key env vars, and
  isolated mount layouts onto each Harness profile; unified manual sign-in
  verification probes through the main launch pipeline (preserving Linux CA
  injection, managed artifact integrity checks, and Windows command-processor
  resolution); and wired bounded isolated-directory CLI/ACP vendor sign-out
  (skipping API-key and global accounts while preserving macOS Antigravity
  Keychain safety).
- **Dynamic pre-action client-FS coverage for Claude Agent ACP:** Wired live
  executable provenance for qualified `claude-acp` launches so host-mediated
  `fs/read_text_file` and `fs/write_text_file` permissions evaluate pre-action
  through OpenCode's permission pipeline, stay strictly scoped to `read`,
  `edit`, and `external_directory`, and fail closed on identity drift or
  fallback runners.
- **Per-account pool isolation, catalog partitioning, and variant parity:**
  Partitioned workspace engine pools, runtime session maps, and catalog
  evidence scopes by `accountId` so sibling accounts minting identical foreign
  session IDs never collide or leak model catalogs; generated reserved Harness
  IDs directly from profile metadata; differentiated Copilot CLI vs
  language-server and standalone `agy acp` vs managed `agy_acp_server.par`
  wire behavior; expanded real-subprocess wire, discovery, auth-required, and
  installer parity across all five Harnesses; and fixed cross-OS Antigravity
  `--uid=` forwarding and per-target installer fold versions.

### Removed

- **Dead and legacy compatibility surface retirement:** Removed unused
  `session/list` boundary wrappers, legacy mode-derivation shims, undeclared
  model-alias tables, vendor-named universal request headers and spawn-ack hold
  aliases, and hardcoded per-vendor branches in shared runtime seams.

### Fixed

- **Audit-fix regression locks:** Added direct behavioral regression coverage
  for quota-failover policy stripping and `id-encoded` effort skips, prior
  same-account pool detachment, zero-catalog post-auth verification promotion,
  in-place Copilot URI `plan` switching, one-shot legacy-version catalog
  invalidation, legacy secret key rotation and removal error propagation, and
  Windows case-insensitive spawn environment variable folding.

## 0.7.4 — 2026-12-09 (superseded by 0.7.5 prior to npm publish)

Internal release tag `v0.7.4` (retained as an immutable git tag; superseded by
`0.7.5` prior to npm publication). Closed the cross-Harness audit conflicts from `0.7.3` plus a
raw code-and-test audit of all five Harnesses: hosts without the
permission-evaluation hook are now refused at load instead of silently
degrading forced asks; Copilot CLI vs language-server catalog evidence is
partitioned by resolved package identity (including symlinked `npx`/`bunx`
runners and legacy pin cold restarts); the cold-seed omission marker can no
longer push a fitting payload over its budget; interrupted bindings rotate
on active-account switch while corrupt auth evidence fails closed. Audit
fixes also cover spawn env preservation for explicitly configured secrets,
`.grok` credential anchors, anchored mode-URI matching (acceptance) with
broad rejection, in-place plan switching for URI-addressed mode catalogs,
wholesale binary-update stamp recomputation, detection-based version
stamps, `-32000` dialect refinement precedence, identity-keying hardening
(account-id validation, NUL-joined secret keys, epoch scoping, discovery
single-flight keys, path folding), quota-failover validation, installer-fold
parity, and wire-level cancellation/asking evidence for Claude ACP, Cursor,
and GitHub Copilot. Remaining hardening continues in follow-up work.

## 0.7.3 — 2026-12-08

Patch release delivering ask-first scoped permissions with per-project/account
granular deny persistence, native OpenCode MCP permission routing across all
five providers, Desktop GUI diff and tool-output fidelity, protected-tail cold
session seeding, live multi-account switching and login isolation across all
five providers, OpenCode `2.4.6+` connect compatibility, and clean static
security hygiene. Published to npm without Sigstore provenance attestation.

### Changed

- **Ask-first protected anchors and granular persistent denials:** Sensitive
  paths (such as `.config/opencode/**`, `.env*`, `.git/**`, and credential
  stores) now prompt interactively with save disabled rather than issuing silent
  upfront denials, while honoring explicit narrow host allow rules and explicit
  host deny rules. Plain user rejections on exact single operands persist in a
  per-project, per-account, per-provider deny store manageable from the
  `/acp-harnesses` panel (never caching approvals and never wildcarding across
  projects, commands, or accounts).
- **Native OpenCode MCP permission parity:** Foreign MCP tool calls now map to
  OpenCode's native `<server>_<tool>` permission action space across all five
  providers (including Cursor `use_tool`, Claude `mcp__*`, `read_resource` with
  `mcp://` URIs, flat-argument MCP tools, and Copilot `execute`-kind MCP hints),
  while checking path operands against protected anchors and external-directory
  rules and flagging unlisted ambient MCP servers for interactive prompting.
- **OpenCode `2.4.6+` connect forward compatibility:** Updated `/connect`
  isolation profile selection to string form fields and moved OAuth remote
  sign-out cleanup onto host credential-removal events for seamless
  compatibility with current and upcoming OpenCode releases.

### Fixed

- **Non-destructive single-call rejections and client-FS isolation:** Single
  declined tool calls now reply with ACP `reject_once` (falling back to
  `reject_always` when absent, reserving `cancelled` strictly for turn or driver
  cancellation while keeping transport outages as protocol errors), preserve
  permission and correction notes on error or cancelled settlements, and isolate
  client file-system permission sources so declining one file request no longer
  cancels parallel file requests or the entire turn.
- **Desktop GUI diff visibility, tool deferral, and five-harness output parity:**
  Generalized skeleton tool-call deferral across all five providers, decoded
  Cursor tool-name metadata, kept single-file edits on native `edit` and new
  file creations on native `write` (removing single-diff observation demotion),
  decoded multi-edit Antigravity batches, enriched fallback observation inputs
  with Desktop-recognized labels and summaries, preserved `resource`, `image`,
  and `terminal` tool blocks, extracted structured tool outputs across all five
  providers, and hardened session configuration option decoding against single
  malformed entries while recognizing `reasoning_effort` and `effort` facets.
- **Protected-tail cold session seeding:** Enforced a bounded fallback character
  budget when context limits are absent or reported as zero, reserving space for
  the newest user directive and active bridge results first while trimming older
  tool outputs from the middle so long histories never truncate the latest
  prompt.
- **Live multi-account switching, engine pooling, and CLI sign-in parity:**
  Switching or removing the active account now rotates live sessions cleanly
  onto a fresh trajectory with per-account workspace engine pooling, per-account
  authentication status and error isolation (stopping one broken account from
  signing out healthy sibling accounts), synchronous launch-cache updates, full
  Copy-Command isolation environment variables and flags, Devin `WINDSURF_API_KEY`
  and `--process-model in-process` isolation, Antigravity `agy acp --login` and
  isolated API-key `settings.json`, Copilot `copilot login`, Cursor dual
  `CURSOR_API_KEY` / `XAI_API_KEY` preservation, and accurate Claude sign-in
  guidance.
- **Static security scanner hygiene:** Eliminated dynamic-execution helpers and
  literal secret-shaped test sentinels across scripts and tests without
  weakening any security or redaction checks.

## 0.7.2 — 2026-12-08

Patch release hardening subagent permission scoping, mid-turn permission checks,
fail-closed credential option rejection, scoped model context limits, cross-OS
and installer alignment, and npm and public-repository packaging hygiene.
Published to npm without Sigstore provenance attestation.

### Changed

- **Credential-shaped plugin options refused closed:** Rejects known
  credential-shaped keys (such as `apiKey`, `token`, `password`, `secret`,
  `*_API_KEY`, and `*_TOKEN`) in `opencode.json` fail-closed at startup instead
  of ignoring them with a warning.
- **Packaging and repository hygiene:** Excluded test-only preview protocol
  modules from npm tarballs and local snapshots (zero test-only SDK imports in
  shipped packages), purged unused fixture archives and retired scripts from the
  public source mirror, declared Babel build dependencies explicitly, unified
  public mirror projection and tarball hygiene checks, and hardened pre-publish
  mirror parity, peeled tag checks, and version-pinned release readback.

### Fixed

- **Subagent permission scoping and mid-turn replacement checks:** Bootstrapped
  internal subagent permission asks and parent-fallback asks now enforce the
  delegate agent's narrowed permission scope (preventing broader parent agents
  from bypassing stricter child `deny` or `ask` rules) and keep staged
  external-directory denials ahead of protected-anchor prompts. Mid-turn engine
  replacements attached during configuration updates now re-verify interactive
  asking posture and `allow_all: "off"` before sending the next prompt.
- **Cross-OS filesystem containment and account cleanup:** Hardened cross-OS
  host filesystem write guards, Windows UNC root containment checks, and
  harness-scoped isolated account cleanup.
- **Scoped model context limits:** Scoped published model context limits
  strictly to the active Harness, executable version, and sign-in epoch so
  stale observations from prior accounts or binaries cannot set an active
  model's context window.
- **Windows profiles, installer parity, and local snapshot checks:** Created
  Windows `APPDATA` and `LOCALAPPDATA` directories consistently for `/connect`
  isolated profiles; aligned `npx hmoc-steward-acp --check` and `--diagnostics`
  Devin binary precedence (`harnesses.devin.bin` ahead of `DEVIN_BIN`) and
  Cursor / Grok Build post-install sign-in guidance (`grok login` or
  `cursor-agent login`) with runtime behavior; excluded home-relative (`~/`,
  `~\`) and bare dot-prefixed paths from direct local snapshot checks to match
  OpenCode `2.4.5` direct plugin loading.

## 0.7.1 — 2026-12-07

Patch release aligning **Cursor / Grok Build** unified hosts, **GitHub Copilot
`1.0.121`** Free account discovery and permission modes, normalized
cross-harness interactive permission asking with per-project **Allow always**
persistence, front-facing subagent permission routing, six-target cross-OS and
WSL hardening, graceful startup fault isolation, secret-redacted
`npx hmoc-steward-acp --diagnostics`, and updated upstream pins
(`@agentclientprotocol/sdk@2.12.1`, `@agentclientprotocol/claude-agent-acp@0.115.0`,
`cursor@2026.12.04` / Grok Build `2.x`, `@github/copilot@1.0.121`, and
`@github/copilot-language-server@1.577.0`) while keeping OpenCode `2.4.5` and
OpenTUI `0.9.13` alignment intact. Published to npm without Sigstore provenance
attestation.

### Added

- **Unified Cursor / Grok Build host support:** Keeps the `cursor` provider and
  `cursor-delegate` agent backward-compatible while resolving unified Grok Build
  binaries (`cursor-agent`, `agent`, `grok`, `~/.grok/bin/agent-host`),
  `GROK_AGENT_BIN` / `CURSOR_AGENT_BIN`, `harnesses.grok-build` and
  `harnesses.grok` config aliases, `GROK_HOME` account isolation, `grok.com` /
  `XAI_API_KEY` authentication, `reasoning_effort` variants, and automatic
  `grok login` vs `cursor-agent login` sign-in guidance.
- **GitHub Copilot `1.0.121` Free account & mode URI support:** Authenticated
  Copilot accounts that do not advertise concrete model rows now report as
  signed in and publish **Auto / Account default** (`nd-delegate`) without
  fabricating model IDs; supports full ACP session-mode URIs (`#agent`, `#plan`,
  `#autopilot`) and Copilot's interactive `allow_all` permission setting.
- **Secret-redacted `--diagnostics` and compatibility issue reporting:** Added
  `npx hmoc-steward-acp --diagnostics` (with optional `--json`) to export a
  token- and path-redacted environment summary that separates true OpenCode /
  ACP compatibility conflicts from missing CLIs, sign-in state, or quota limits
  and links true conflicts directly to the Compatibility Conflict GitHub issue
  form.
- **Antigravity API key sign-in:** Added `GEMINI_API_KEY` key and environment
  methods alongside OAuth and CLI sign-in in OpenCode `/connect`.

### Changed

- **Normalized cross-harness interactive permissions and per-project persistence:**
  - Stock OpenCode `v2.4.5` default `.env` protection rules no longer force
    unrestricted sessions out of each Harness's own global-plus-project policy,
    while live protected-anchor checks still guard `.env`, SSH, and credential
    files even under blanket allow rules.
  - Interactive `ask` rules mediate through OpenCode permission cards across all
    five Harnesses (asserting Copilot `allow_all: "off"` or each Harness's
    verified asking mode; never misrouting coding turns into read-only Q&A
    `ask` modes).
  - Approving **Allow always** on OpenCode `v2.4.5` persists per-project inside
    OpenCode's native permission store and forwards `allow_always` cleanly when
    OpenCode permits saving (exact single clean shell commands without wildcard
    widening, plus web origins `https://host/*`), while honoring OpenCode's
    save/auto restriction flags and keeping compound shell commands ask-once.
- **Graceful startup fault isolation:** A provider ID collision now isolates
  only the colliding Harness while mounting the remaining Harnesses cleanly;
  optional host hooks degrade with a warning when absent, and unknown future
  option keys warn-and-ignore while retired unsafe keys continue to refuse load.
- **Updated upstream pins:** Bumped `@agentclientprotocol/sdk` to `2.12.1`
  (holding `@opentui/core` and `@opentui/solid` at `0.9.13` to match OpenCode
  `2.4.5`), `@agentclientprotocol/claude-agent-acp` to `0.115.0`, Cursor / Grok
  Build to `2026.12.04`, `@github/copilot` to `1.0.121`, and
  `@github/copilot-language-server` to `1.577.0`.

### Fixed

- **Quota vs sign-in separation and post-auth discovery:** Vendor `-32000`
  quota exhaustion no longer overwrites sign-in state or wipes cached catalogs;
  explicit post-auth discovery now refreshes catalogs even when a Harness runs
  through pinned `npx`, and manual sign-in verifies with a zero-prompt probe
  before marking an account signed in.
- **Permission normalization and streaming asks:** Benign incomplete streaming
  permission payloads and extra vendor metadata fields now prompt interactively
  instead of cancelling silently, `apply_patch` payloads validate every target
  path against workspace and protected-anchor boundaries, and conflicting path
  aliases, credentialed URLs, or malformed operands stay refused closed.
- **Subagent permission routing and compaction continuity:** Permission prompts
  from correlated internal subagents now route cleanly to their child session
  (bubbling to the active OpenCode root session and surviving parent turn
  settlement), `/compact` preserves the active mode agent and refreshes root
  permission intent, and the loopback MCP bridge keeps connections alive during
  long interactive permission waits.
- **Input handling and cross-OS portability:** Preserved skill inputs on
  foldable turns, scoped leading-slash escaping strictly to Antigravity so POSIX
  paths remain intact on Devin, Claude Agent ACP, Cursor, and Copilot, and
  hardened Windows `.ps1` shims, hidden consoles, process-tree cleanup,
  `APPDATA`/`LOCALAPPDATA` account isolation, WSL executables, bounded
  `.tar.gz` extraction, and prerelease OpenCode version checks.

## 0.7.0 — 2026-12-06

Minor release introducing five-harness OpenCode native provider parity
(**Devin**, **Antigravity**, **Claude Agent ACP**, **Cursor**, and **GitHub
Copilot** registered under `github-copilot-acp`), multi-account `/connect`
synchronization, compaction and restart continuity, **OpenCode `2.4.5`**
alignment (`@opencode/plugin@2.4.5`, `@opencode/client@2.4.5`,
`@opentui/solid@0.9.13`), **Agy `1.5.25`**, **Devin `3000.16.16`**,
**`@agentclientprotocol/sdk@2.12.0`** alignment, and aligned English/Vietnamese
end-user documentation plus an agent-assisted onboarding skill on
`https://github.com/shynlee04/hmoc-steward-acp`. Published to npm without
Sigstore provenance attestation.

### Removed

- Retired Steward's custom hosted interface, tool, and RPC; OpenCode owns
  native root and child sessions.
- Retired legacy custom delegate tools, doctor/setup menus, legacy model slot
  chains, custom consent envelopes, and experimental Freebuff registration from
  the active runtime.
- Trimmed shipped runtime dependencies from 11 to 3 (`@opencode/client`,
  `diff`, `jsonc-parser`): deleted unused `ajv`, `ignore`, `ipaddr.js`,
  `micromatch`, and `web-tree-sitter`; moved `zod` and `gray-matter` to
  `devDependencies`; replaced `ai` with `devDependencies["@ai-sdk/provider"]`
  (`3.0.19`) matching `@opencode/plugin@2.4.5`.
- Removed `effect` from active runtime paths (`devDependencies`-only).

### Added

- **5-Harness ACP provider support:** First-class `devin`, `antigravity`,
  `claude-acp`, `cursor`, and `github-copilot-acp` providers, native OpenCode
  `/connect` multi-account synchronization, `/acp-harnesses` TUI and Desktop
  **Settings** > **ACP Harnesses** management views, and scoped loopback
  `opencode_subagent` MCP bridging with `true | "same-provider" |
  "same-provider-auto" | false` modes.
- **Session continuity, compaction & role narrowing:**
  - Active in-flight turn tracking separated from persisted session bindings,
    with smooth mid-turn prompt queueing and cross-provider cache cleanup when
    switching Harnesses or native providers.
  - Compaction synchronization for compatible ACP peers and clean fresh-session
    rotation preserving post-compaction summaries across OpenCode `/compact`
    boundaries.
  - Separated owned root/child session bindings from observed foreign child
    sessions, with strict role-narrowing validation on session continuation.
- **Agent-assisted onboarding & bilingual end-user docs:** Added
  `docs/README.vi.md`, `docs/agent-install.md`, `docs/agent-install.vi.md`, and
  the self-contained `skills/hmoc-steward-acp-onboarding/SKILL.md` guide,
  keeping all English and Vietnamese documentation synchronized for `0.7.0`.
- **ACP SDK `2.12.0` alignment:** Updated capability decoding, `stdio`
  transport support, structured diff paths, clean settlement error reporting,
  boolean/grouped config options, and ordered prompt tracking.

### Changed

- **Supported baseline:** Aligned to OpenCode `2.4.5`, OpenTUI `0.9.13`, Bun
  `1.4.5`, Agy CLI `1.5.25` (default `agy acp` with verified managed `1.4.3`
  fallback on macOS/Windows; no automatic managed fallback on Linux), Devin CLI
  `3000.16.16`, `claude-acp` (`@agentclientprotocol/claude-agent-acp@0.114.0`),
  `cursor` (`cursor-agent` `2026.12.02`), and `github-copilot-acp`
  (`@github/copilot@1.0.119` / `@github/copilot-language-server@1.576.0`).
- **Upgrade & downgrade compatibility caveat (`0.6.2 -> 0.7.0`):** Existing
  `0.6.2` durable session bindings upgrade cleanly on read. **Downgrading back
  to `0.6.2` after bindings have been updated by `0.7.0` is not guaranteed.**

### Fixed

- **Agy `1.5.25` slash-command wrapper collision:** Escaped slash-command-shaped
  tokens inside serialized delivery envelopes so `agy 1.5.25` no longer treats
  wrapped JSON tokens like `/compact` or `/plan` as interactive slash commands
  while keeping file paths intact.
- **Security & containment hardening:**
  - Scrubbed loader, interpreter, and reserved environment overrides (`LD_*`,
    `DYLD_*`, `NODE_OPTIONS`, `BUN_OPTIONS`, `PYTHON*`, `BASH_ENV`, `ENV`,
    `PATH`, `DEVIN_CLOUD`, publishing tokens) from spawned ACP subprocesses,
    binary probes, and stderr exit diagnostics.
  - Re-verified `realpath` workspace containment immediately before queued
    writes, enforced bounded `16 MiB` reads, refused lexical fallbacks on
    canonical resolution errors, and added macOS/Windows case-folding,
    single-slash `file:/` URI handling, and expanded protected reference anchors.
  - Hardened the loopback MCP HTTP bridge (body read timeouts, JSON-RPC `2.0`
    validation, malformed/idle socket teardown, disabled-bridge refusal),
    cross-OS zip archive extraction bounds, and fail-closed installer CLI flag
    parsing (`bin/hmoc-steward-acp.mjs`).
- **Compaction, history & subagent fixes:** Improved compaction boundary
  detection, excluded unrelated historical child rows from cancelled turn
  dispositions, preserved active transport state across failover and resume
  writes, prevented premature driver eviction during active turns, and preserved
  foreground `opencode_subagent` output semantics.
## 0.6.2 — 2026-11-08

Patch release, published to npm on 2026-11-09 (`dist-tags.latest`;
tarball sha256
`919e2ec3b0ee5c9bab6d2b9a25cced32866a38337c802add8b318ad14bff9da3`).
Non-attested — owner UAT-acceptance is pending. No new capability over
`0.6.1`: the payload is the ND-P01 defect-hardening frontier across
native delegation, the S2 bridge, permission diagnosability and the
settings seam, plus the aligned development baseline — OpenCode `2.2.6`
(`@opencode/plugin` `2.2.6`), Devin CLI `3000.12.32`, `antigravity-acp`
registry pin `1.4.3` (the `agy_acp_server.par` artifact, distinct from
the `agy` CLI companion `1.5.3`). The immutable published tarball's own
copy of this section still reads "Prepared, not published, not
UAT-accepted"; this entry is the corrected record, not an upstream
correction.

### Fixed

- Withheld `kind:"compaction"` requests and degenerate fold windows
  fence loudly instead of finishing a silent `auxiliary` result; the
  visible native window folds into a durable compaction transcript
  (ND-36, ND-38).
- Native delegation deliveries carry the canonical `<native-delivery>`
  envelope on every delivered plan (ND-37).
- A never-established failed event feed re-opens after a bounded
  cooldown instead of latching dead (ND-39).
- Permission diagnostics carry named leg, identity and verdict reasons
  (ND-40 + the consolidated permission-frontier repair). Infrastructure
  outages now answer JSON-RPC `-32603` with the named reason (ND-43);
  vendor rendering of the error remains unobserved.
- Aborted turns whose text opened a `hivemind-bridge` fence journal one
  bounded `bridge-dropped` row; dead turns keep zero side effects
  (ND-41).
- A fence-shaped `unparsed` emit earns exactly one visible `[bridge]`
  note naming the structural reason and remedy; `no-directive`, grant
  refusals and the nonce anti-oracle stay invisible (NBR-13).
- `usage_update.size` learns a scoped `contextLimit` evidence row for
  the seed guard, deduped per `(model, tokens)` (ND-42).
- Settings RPC output passes the host `RpcOutput` JSON codec; health
  reports the effective policy the admission actually uses (SET-17,
  SET-18).

### Known limitations (candidate ledger)

- The continuity residual (U4) — fresh-trajectory seed recall plus
  current-instruction delivery on a new trajectory — remains an open
  plan unit. The public-seam evidence redo (U2) and the spec/status
  reconciliation (U3) are closed in the private 0.6.2 production-audit
  records (`u2-public-seam-evidence.md` and `u3-spec-status-reconciliation.md`).
- Named seam residuals stay fail-closed, never silently skipped: a
  durable transcript row carrying a binary attachment pauses seeding
  with the named "transcript could not be verified" reason, and a
  restamp whose durable listing lost a previously stamped id cannot
  recover that id. Both are recorded product decisions, not claimed
  fixes.
- Live acceptance legs are partial: final-candidate Devin (8/8 bounded
  file/Git/worktree operations) and Antigravity (writes, Git,
  worktree) probes passed, with Antigravity's outside-workspace native
  reads refused by its own policy even though writes succeeded. The
  hosted mounts, Cursor hosted mount and child journey, the S2 bridge
  re-drive and the permission-diagnosability probe are UNVERIFIED.
- Neither final-candidate probe surfaced a permission ask, so the
  ND-43 `-32603` outage-attribution path is implemented and
  unit-verified but not observed in vendor rendering.
- Claude cells stay `BLOCKED-U` until owner sign-in (`-32000
  Authentication required` observed on the live child).
- Freebuff live file-tool checks are authentication-blocked: its catalog
  request returned HTTP 401. No live paid admission or purchase ran.
- The REQ-REL-20 candidate-bound runtime envelope and owner TUI UAT
  remain pending; `release/*.json` keep `state: "pending"`. No
  production-readiness claim.

## 0.6.1 — 2026-11-06

Patch release. No new capability over `0.6.0`: the payload is scoped
test and seam hardening (MH-53) from a bounded, hand-picked mutation
campaign over the Cursor delegation surface. Publication, including
registry readback, is recorded on the separate release receipt and is
not claimed here; human TUI acceptance remains pending. No dependency
moved beyond version
metadata. The development baseline is unchanged: OpenCode 2.2.5, agy
CLI 1.4.12, Devin CLI 3000.11.234.

### Changed

- The delegation boundary-install decision moved out of the
  `server.ts` call-site conditional into the named exported seam
  `delegationEngineHooks(profile, hooks)` in the session-list boundary
  module, which `server.ts` now composes. Behavior is unchanged: a
  profile declaring `engineBoundary` gets its launch pair wrapped so
  `listSessions` refuses an unscoped call (REQ-CUR-06); a boundary-less
  profile gets the identical pair back untouched.

### Test hardening

- Cursor's launch fallback is pinned verbatim — `homeFallback:
  [{ base: "home", relPath: ".local/bin/cursor-agent" }]` — so the
  configured-first install contract (REQ-CUR-01) now fails on a mutated
  relPath instead of passing silently.
- Both `delegationEngineHooks` branches are pinned at the seam — the
  wrapped pair refuses an unscoped `listSessions` and forwards scoped
  callers, the identity pair is returned untouched. These are scoped
  pins over named surfaces, not suite-wide mutation coverage, and no
  mutation score is claimed.

### Evidence and limits

- Campaign verdicts, including survivor-rerun results, live in the
  private mutation audit record; this entry claims only the scoped
  pins above and no global coverage.
- Live harness evidence is unchanged from `0.6.0`: raw ACP receipts for
  the Antigravity ACP server `1.4.3` and `cursor-agent`
  `2026.11.05-86047df` on darwin-arm64 (2026-11-06) are wire-level
  evidence, not hosted, TUI or native plugin-path proof — dogfooding
  and owner TUI UAT remain pending.
- Devin, Claude and Freebuff sign-ins still gate their live cells:
  `devin auth login`, the Claude adapter's account-OAuth `--cli` login
  (the free Claude App route stays upstream-blocked and there is no
  API-key path), and the official Freebuff client. Cursor exposes no
  discrete thinking control. Owner UAT (UAT-01..08) and the REQ-REL-20
  envelope remain pending.

## 0.6.0 — 2026-11-06

Minor release adding a fifth delegate Harness, **Cursor**, opt-in only.
Publication is bound to the release receipt and is not claimed here;
registry readback and human TUI acceptance remain pending. No dependency
moved beyond version metadata. The development baseline is unchanged:
OpenCode 2.2.5, agy CLI 1.4.12, Devin CLI 3000.11.234.

### Added

- **Cursor** (`cursor-native`, REQ-CUR-01..11): native delegation and
  main-session provider over the installed `cursor-agent acp`, plus a
  hosted Cursor view. Both stay off until `harnesses.cursor.enabled` is
  set or `harness: "cursor"` is selected; Cursor never takes a fallback
  slot. Sign-in is the official `cursor-agent login`; the plugin never
  installs Cursor and never reads Cursor credentials.
  - Models come verbatim from the signed-in account's live catalog
    (47 ids observed on 2026-11-06, including `default[]`, Cursor's
    Auto). Cursor exposes no separate thinking control — reasoning is
    fixed inside each model id — so a configured `cursor_thinking` or a
    `#variant` is refused by name instead of guessed.
  - Delegated work runs in Cursor's `agent` mode; `plan` and `ask` stay
    selectable. Shell commands ask through OpenCode's permission prompt
    and the plugin never answers "allow always". Cursor applies file
    edits itself without a permission request, so an agent role that
    restricts any action class is refused before Cursor starts.
  - Sessions are listed for the current workspace only; continuation
    reloads the real Cursor session. `resume`, `close` and `fork` are
    not offered by Cursor and are refused by name.
- `hivemind-doctor` session checks now report a signed-out harness as
  `blocked` / `signed-out` with that harness's own sign-in action
  (`devin auth login`, the Claude adapter's `--cli` login,
  `cursor-agent login`) instead of a generic probe failure.

### Changed

- Engine boundaries are declared as Harness Profile data; the shared
  workspace-scoped `session/list` boundary now serves Claude and Cursor.
  Claude's behavior and refusal text are unchanged.

### Evidence and limits

- Raw ACP turns on darwin-arm64, 2026-11-06: Cursor `2026.11.05-86047df`
  and the Antigravity ACP server `1.4.3` passed reply, file edit, shell
  command with permission, mid-turn cancel, workspace-scoped list,
  `session/load` replay and continuation. On the same machine the Devin
  CLI, the Claude adapter and Freebuff were signed out, so their turns
  stopped at sign-in (Freebuff's catalog answered HTTP 401). This is
  raw-protocol evidence, not plugin-path proof: dogfooding and owner TUI
  UAT are pending.
- Cursor on Linux and Windows is unverified. Claude stays a default-off
  preview (account OAuth only; the free Claude App route stays blocked).
  Freebuff stays experimental and default-off.

## 0.5.0 — 2026-11-06

Minor release. While the package is pre-1.0, retiring the public
`hivemind-setup` actions `status`, `verify`, `probe` and `preflight` is a
breaking surface change, so the minor line moves. This section describes
the release prepared for publication; publication itself is bound to the
release receipt and is not claimed here — registry readback and human
TUI acceptance remain pending. The release moved no dependency of its
own beyond version metadata, but the shipped tuple did move since
0.4.2: `@opencode/client` from 2.2.1 to 2.2.5, `effect` from 4.0.1 to
4.0.6, and the build/test pins
`@opencode/plugin` and `@opencode/theme` from 2.2.1 to 2.2.5 plus
`@opentui/core` and `@opentui/solid` from 0.7.0 to 0.8.0. The OpenCode
peer range is unchanged at `>=2.1.4 <3`; the OpenTUI peer floor is
raised from `>=0.6.8` to `>=0.8.0` — a real support-floor raise, not a
label change. The detected, pinned and tested development baseline is
OpenCode 2.2.5, agy CLI 1.4.12 and Devin CLI 3000.11.234; that is a
bounded baseline, not a certification of the whole declared range —
runtime evidence stays bounded and owner UAT is pending. Freebuff
remains deferred on the upstream `403 free_mode_cli_required` refusal;
no new Freebuff work ships in this release.

### Changed

- The public `hivemind-setup` surface is exactly `health` | `next` |
  `choose` (SET-09). `health` is a pure static read — filesystem stat,
  KV read, option parse, zero engine spawns and zero writes; `next` and
  `choose` keep the fingerprint and revision guards, persisting only on
  real change. Engine contact is `hivemind-doctor`'s bounded `check`
  (`initialize` depth, or consented `session` depth), `install`,
  `sign-in` and `sign-out`, never a setup step. The retired action names
  are historical; the embedded skill, `/hivemind-setup` command, tests
  and docs were migrated with them.
- Project-scoped settings and catalog publication matured (MH-51/MH-52):
  a named foreign-default route on the provider seam with settings-write
  publish invalidation, and `cwd`-scoped `session/list` on the shared
  engine port. Published harness model ids through `opencode.models`
  are metadata-only advertisements, not an entitlement or capability
  guarantee.

### Added

- An optional, default-off Claude harness lane pinned to
  `@agentclientprotocol/claude-agent-acp` 0.99.1 with Claude Agent SDK
  0.3.312 and bundled Claude Code 2.1.312, authenticating through the
  vendor account OAuth flow only —
  no API-key support. Evidence is bounded to a 2026-11-05 real-host
  initialize, an empty-session catalog and metadata publication on the
  observed default model's effort variants. Task execution, config
  writes, mode/model/permission surfaces, `session/list` behavior and
  human UAT are unproven, and Claude is not certified for production
  execution. The vendor's Free App admission route remains BLOCKED and
  is not replaced by paid or API-key support.

## 0.4.2 — 2026-10-29

Patch release. No support floor is raised or lowered: the declared range stays
OpenCode v2.1.4 or later within v2 (below v3), and the OpenTUI peer declaration
stays `>=0.6.8`. The shipped `@opencode/client` runtime dependency moved to
2.2.1, and the OpenCode and OpenTUI packages this repo builds and tests against
moved to 2.2.1 and 0.7.0. This is not a broad runtime compatibility
certification. Runtime evidence is bounded: 6 native-delegation routes (Devin
and Antigravity each delegating to self, other harness, and an executor subagent)
were exercised with passing markers on an OpenCode 2.2.1 host. Hosted attach,
multimedia, older inference ACP, sidecar rebind, and the owner's TUI UAT remain
pending or unproven. An earlier bounded test linked the 2.2.1 client to an
OpenCode 2.1.4 server across plugin registration, session/RPC and TUI surfaces.
Freebuff upstream remains blocked (`403 free_mode_cli_required`).

### Changed

- The shipped runtime dependency `@opencode/client` moved from 2.1.4 to
  2.2.1. Development pins moved to `@opencode/plugin` 2.2.1, `@opencode/theme`
  2.2.1, `@opentui/core` 0.7.0, `@opentui/solid` 0.7.0, and the
  `@opentui/core` theme override to 0.7.0. Peer declarations and the declared
  support range are unchanged.
- Declaration checks: the plugin TUI declaration file is byte-identical
  between 2.1.4 and 2.2.1, and the `@opentui/solid` `index.d.ts` /
  `components.d.ts` plus `@opentui/core` `index.d.ts` / `syntax-style.d.ts`
  are byte-identical between 0.6.8 and 0.7.0. The Promise plugin/client
  declarations gained members additively. `@opencode/theme/tui` gained the
  `migrateV1NewDesigns` export; no broader theme equivalence was checked.
  OpenTUI core 0.7.0 also moves native ABI, renderable, scroll-chain and
  stdin-parser declarations; only the surfaces the root suite covers were
  exercised, and the rest remain unverified.

### Fixed

- A fresh native delegation on an OpenCode 2.2.1 host is no longer refused as
  restricted by the host's own browser-availability marker. 2.2.1 appends an
  ordered `{browser:* deny}` + `{skill:"browser" deny}` pair to every agent
  until a desktop browser attaches, while 2.1.4 and earlier append the browser
  rule alone. OpenCode runs its config plugin before the browser plugin and no
  later internal plugin mutates `permissions`, so real operator configuration
  is appended before the availability signature and always keeps its intent.
  The tag is positional and tries the untagged ordered pair first, then an
  untagged trailing `{browser:* deny}` alone. A paired tail tags both rules. A
  reordered two-rule tail still tags only its trailing browser rule, leaving the
  earlier `skill` deny as role or operator intent, so a genuine skill
  restriction still refuses. A rule whose provenance the caller already
  supplied is never retagged, and a pre-tagged rule in a candidate suffix
  prevents that signature from matching. The merge receives raw arrays with no
  provenance bit, so an arbitrary untransformed caller array whose tail matches
  the signature is ambiguous and is read as availability. Previously, with the
  2.2.1 pair, neither rule was tagged, both read as intent, the `browser` and
  `skill` classes had no coverage channel, and admission refused before any
  `session/prompt`.
- Seeding a fresh trajectory no longer fails because a session's durable
  history carries rows this plugin does not author. The durable listing
  projection knew only the two synthetic carriers this plugin writes, so an
  instruction-file load, a steer/plan-mode/background/restart notice, a shell
  completion row, a failed compaction barrier, a prompt file/skill/agent
  sidecar or a background shell paused every later seed with "the durable
  transcript could not be verified". The projection now mirrors the host's own
  lowering, including per-mime sidecar decoding and host notices under their
  durable id, and scopes corruption to the visible post-barrier window.
  Binary attachments and genuinely malformed or unknown rows still fail closed.
- The packaged `bin/hmoc-steward-acp.mjs` ships executable mode 0755; earlier
  tarballs carried 0644.

## 0.4.1 — 2026-10-27

Patch release. Live receipts on the development host cover the six non-paid
bridge cells (Devin and Antigravity mains delegating to Devin, Antigravity and
named OpenCode children), `self` and `sessionID` continuation, the
`child_status` and model-only routes, and one observed cross-provider model
switch. Freebuff headless inference is not fixed: the upstream service refuses
free-mode completions with `403 free_mode_cli_required` on both free and paid
catalog rows, and the Freebuff terms restrict free-tier inference to the
official interactive clients. The Freebuff harness therefore ships
unconfigured/experimental; supported alternatives are the paid Codebuff SDK or
BYOK inside the official client.

> **Correction (2026-10-30):** the `harnesses.<id>.permissionPolicy` facet
> described in the Added bullets below did not ship — the parser refuses the
> key by name and names the replacement: your OpenCode `permissions` list and
> `agents.<id>.permissions` rows, merged last-match-wins. The global
> `delegate_approve` option is the bounded residual answer for asks the host
> pipeline leaves open, as the Changed section states. The Added bullets are
> kept as shipped history.

### Added

- Per-harness delegation options are configurable per project under
  `plugins[].options.harnesses.<id>` in `opencode.json`: `models`, `bin`,
  `limits`, `bridge` and `permissionPolicy`. Options parse once at plugin
  load, and an unknown facet inside a harness entry refuses the load by
  name instead of being ignored or coerced.
- `harnesses.<id>.bridge` is a strict boolean opt-in (default off) that
  lets that harness's delegated session call back into OpenCode with the
  `delegate` and `child_status` capabilities. The grant is minted once per
  new session binding, so enabling never reaches existing sessions, while
  disabling stops further bridge callbacks on existing bindings after the
  options reload without rewriting the stored record.
- `harnesses.<id>.permissionPolicy` chooses how that harness's foreign
  permission asks are answered: `ask` shows the host permission card and
  fails closed when the endpoint is unreachable, `allow_once`
  automatically answers every foreign ask with that ask's own
  `allow_once` option — cancelling when the ask offers none — and
  persists nothing, and `deny` refuses by name before any card. The
  global `delegate_approve` option is the fallback and resolves `ask` for
  any unrecognized value. No option value grants a saved or standing
  approval — there is no "always" vocabulary.
- Permission mediation outcomes — policy deny, endpoint unavailable,
  foreign-deny-wins, cancelled — surface as named refusals in the
  delegate-visible turn stream instead of silent stalls.
- The `delegate` bridge directive accepts an optional `sessionID` to continue
  an owned native child on the same target. The pointer is forwarded verbatim
  and `model` is always omitted, so the host binds the child's stored model
  and role; a `{model}` target, `reference: true` or a caller model selector
  refuses by name (`continuation-target-invalid`,
  `continuation-model-override`). Ownership stays the tool's verdict — a
  missing, wrong-parent or cross-provider session id refuses before any
  dispatch.
- `{agent:<id>}` bridge targets run named host agents in a plain OpenCode
  child on the agent's own configured model — never a foreign session. The
  call prefers the injected `hivemind-delegate` tool, falls back to the
  legacy `subagent` name, and refuses `tool-not-advertised` when neither is
  advertised; a `background` named-agent run rides the `subagent` builtin
  only. An unknown agent or a failed create, prompt or wait refuses as
  `agent-unavailable` or `agent-child-failed` instead of failing open onto
  a foreign stream. `{harness, agent}` qualifies the harness's own
  registered delegate agent or refuses `agent-not-on-harness`. A `self`
  target delegates the binding's confirmed selection.
- A selected host skill row delivers its body once on the bound trajectory
  under a host-origin label — never as system authority or user speech —
  and is never relabelled or replayed.
- Freebuff children gain host-mediated file access: `read_files`,
  `write_file` and `str_replace` are the declared exception to the
  deny-everything tool policy, each request routed through the host's
  client-fs mediation under the same permission pipeline — never a
  worker-local fs. Windowed reads never widen past the pinned bounds and a
  present-but-non-numeric bound refuses by name with zero fs requests.

### Changed

- Supported host baseline is OpenCode v2.1.4 or later within v2 (with
  OpenTUI 0.6.8); the pinned Antigravity ACP server build is 1.4.3
  (developed against Antigravity CLI 1.4.7).
- Foreign permission asks and client-fs mediation ride the host's own
  permission pipeline — configured rules, saved allows and evaluate hooks
  decide — replacing the duplicated local evaluator that had drifted from
  host semantics. Devin delegated sessions pin the advertised
  `accept-edits` mode, Antigravity asks route the same way and previously
  silent cancels surface by name. The `delegate_approve` option remains
  the fallback for residual asks only; nothing gains a saved or standing
  approval.
- A binding whose child answers under a different Harness no longer refuses
  before foreign work: the mismatch becomes a mid-session switch — a fresh
  foreign session starts at turn 0 and receives every unconsumed user and
  skill row plus the complete stamp history, while the replaced trajectory
  row is preserved.

### Fixed

- Replayed provider-executed tool history could kill a session switched off
  a Harness provider: the host replayed persisted observation pairs
  verbatim and the destination adapter rejected the assistant `tool-result`
  content, so every later turn and compaction failed for the new provider.
  A sanitizer on the `context`, `compaction` and `generate` session hooks
  drops a provider-executed `tool-result` and its paired call
  when the pair is marked for a carrier other than the destination — and,
  because carrier pairs lose their mark on replay, also drops every
  unmarked provider-executed pair at a non-carrier destination, including
  pairs an unrelated provider may have produced. Pairs marked for the
  destination itself, non-carrier-marked parts and non-provider-executed
  parts pass through, and the hook is best-effort and never throws. The
  emit itself stays host-owned — the defect is documented locally, not
  reported upstream — and the mitigation is proven on one observed
  provider switch plus its contract tests, not a general cross-provider
  guarantee.
- A bridge caller whose owned nonce expired or was already replayed now gets
  exactly one visible `[bridge] refused: <reason>` note instead of a silent
  delegation stall; forgery-shaped and cross-binding classes stay
  journal-only.
- An ambiguously answered permission create is never replayed: an ask the
  host already answered, or a consent card whose delivery is uncertain,
  resolves through a bounded reject-release instead of a duplicate card, and
  transient host-permission endpoint stalls recover. Bare foreign asks are
  enriched with the observed tool-call facts before the card is shown.
- A permission ask held past the Freebuff worker's request ceiling no longer
  produces an early `FREEBUFF_FS_DENIED` while still pending: the fs channel
  carries no timer and settles only on the response, the bound turn's abort
  or worker close.
- A re-asked paid admission under an identical tool call never replays a
  settled verdict, and a refunded purchase classifies from the server's
  canonical message: the dead lease clears, the conversation retires as
  `freebuff-conversation-refunded`, and every later prompt, model write or
  load refuses until a fresh explicit admission; the retired session leaves
  the listing. An unselected turn names the eligible catalog keys it can
  see — or says none is eligible — and points at the free doctor session
  bootstrap rather than silently choosing one.
- Repeated mid-session Harness switches preserve every switched-out
  trajectory generation under its own foreign session instead of skipping
  or overwriting the first generation's row, and a lost settlement write
  heals from the verified prompt echo plus a replayed assistant tail instead
  of pausing every later turn; unprovable states still pause by name.
- Generated tier aliases no longer squash a real wire carrier's effort menu,
  scope-stale catalog rows are eagerly withdrawn on an auth-epoch advance,
  and the broker epoch seeds from recorded auth state; an owner-reported
  epoch never re-scopes an external-credential Harness's inventory, and the
  bridge no longer pre-gates carrier admission — the delegate tool owns
  that check.
- The deny-mode Freebuff provider no longer projects its sentinel as a
  selectable main model.
- Freebuff delegates show readable provider display names instead of
  internal identifiers in agent-facing listings. The public model id stays
  the opaque catalog key, and harness ids, defaults and stored config keep
  their previous values.
- Freebuff requests use the upstream header names and signing set. The
  catalog GET carries `x-freebuff-catalog-protocol: 1` and
  `x-freebuff-client: cli`; scoped session requests carry the protocol
  header and the device signature headers are `x-freebuff-device-ts` and
  `x-freebuff-device-sig`. The catalog fetch id
  `x-freebuff-catalog-fetch` rides inside the Ed25519-signed header set on
  every session and completion request, so the id the signature covers is
  the id the request sends.
- Freebuff session bodies are decoded strictly at the boundary. The
  conversation-facts response and the admission response accept only known
  statuses, and an `active` status must carry its bound `instanceId`,
  `model`, `admittedAt`, `expiresAt` and `remainingMs`. A malformed body
  fails closed as `freebuff-session-facts-invalid` or
  `freebuff-admission-refused` instead of passing a cast. The first facts
  read after admission must prove the same bound instance and an unexpired
  server window before a turn rides the lease.
- The Freebuff catalog reads `issuedAt`, `refreshAt` and `opensAt` as
  finite epoch-millisecond numbers. A present non-numeric value is refused,
  and a malformed `opensAt` row stays ineligible, so a gated row cannot
  unlock through a string value.
- An unselected Freebuff `session/new` no longer emits a `select` config
  option without a current value. The model selector stays out of
  `configOptions`, and the catalog travels on the standard top-level
  `_meta["freebuff/catalog"]` carrier for `session/new`, `session/load` and
  `session/set_config_option` responses plus `config_option_update`
  frames. Unselected discovery stays valid, no default model is invented,
  and a refused `freebuff/model` or `freebuff/effort` selection creates no
  session and spends nothing.
- Freebuff lease and conversation facts travel on standard ACP carriers:
  `session_info_update` `_meta["freebuff/session"]` and the prompt result's
  `_meta["freebuff/run"]` for usage and the final snapshot. The invented
  session-update variants are gone. Native delegation records each
  observation for its owned child, rejects an `instanceId` or model
  mismatch, and exposes the freshest one through child inspection with a
  `liveAttached` marker. That marker is `false` after a restart, so a
  recorded observation never presents a stale lease as live and never
  becomes catalog evidence or an entitlement claim.
- The admission consent card shows the validated decision facts for the
  selected model: its key and readable label, the server's declared
  session price when present as a finite number, the available balance and
  the daily reset instant. An absent or null fact renders `unknown`, never
  zero and never free. A prospective new-window duration is not shown
  because the server does not provide one, and an active-window expiry is
  not inflated into one.
- The setup effort (`thinking`) check validates a configured `model#effort`
  value against that model row's own metadata instead of an unattributed
  global menu. A row whose metadata omits efforts stays unknown, so a
  configured effort from another model is reported as stale rather than
  accepted, while legacy rows without metadata keep the generic check. No
  full or live setup pass is claimed.
- ACP engine spawn and close now run through one ownership seam:
  process-group ownership is proven before any group signal, concurrent
  hosts are spared during reconcile, and a throwing close or reap reports
  instead of silently succeeding. Abandoned late spawns and timed-out CLI
  probes are reaped and reported.
- An interrupted foreign turn records as an interruption instead of an
  unknown-finish failure.
- A Freebuff child re-binds its owned session reference on `session/load`
  without buying a new lease and replays the persisted lease on the
  standard carrier; a refused attach persists its stop fact only when a
  fold exists.
- `hivemind-doctor` refuses `sign-out` on harnesses whose credentials are
  managed externally.
- Applied reasoning effort no longer looks like a silent model. Each settled
  native turn records its non-empty thought-frame count and size in the
  existing journal, and a turn whose effort is confirmed but which received no
  reasoning says so as ordinary text. Received reasoning stays verbatim; no
  placeholder is invented.
- A repeated Freebuff admission cannot inherit an earlier approval. An unknown
  session price, an automatically decided permission result or a settled
  approval from another admission refuses, and every new paid admission needs
  its own explicit human confirmation.
- The local build freshness check compares the current dereferenced dependency
  directory with the identity the manifest recorded, so a plugin installed from
  a symlinked `node_modules` reports fresh while a retargeted or missing
  dependency still refuses by name.
- Release and CI workflows pin the same Bun 1.4.4 runtime the development
  baseline declares, and a regression refuses any future stage that drifts.
- A foreign harness can ask the host to read a declared reference instead of
  being granted the directory. `delegate` accepts an optional
  `reference: true`, admitted only for a configured native role whose effective
  host rules are deny-all plus path-scoped `read`/`external_directory` inside
  the declared roots, with its own model and no parent-session widening. Any
  other reader, a caller-supplied model, a disabled bridge or a refused target
  reports `reference-roots-unavailable` with the reason and how to fix it.
  Ordinary delegation is unchanged, and a reader is never inferred from a role
  name or a prompt.

## 0.4.0 — 2026-10-22

Breaking pre-1.0 cleanup.

### Removed / unsupported

- `devin_run` and its one-shot `devin` CLI interface are removed: `-p`,
  `--cloud`, `--agent-type`, `--permission-mode` and
  `--respect-workspace-trust`, plus the one-shot kill/timeout path, are
  unsupported **as removed one-shot interface only**. The retained
  `devin_session` tool still takes its own `cloud` and `agent_type` inputs
  through the shared `devinAcpArgv` builder — those flags are gone with the
  one-shot CLI, not with the ACP session surface. The one-shot
  `--respect-workspace-trust` behavior and the exact one-shot kill/timeout
  semantics have **no replacement** on the ACP surface.
- The duplicate `devin_doctor` tool is removed with no aliases or
  compatibility shims; `hivemind-doctor` is the sole setup-diagnostic
  doctor surface — engine checks are doctor verbs, not setup verbs.
  `devin_session` (persistent ACP sessions), `delegate-devin`,
  `hivemind-delegate`, `devin-children` and `hivemind-setup` remain the
  public agent surface.

### Changed

- `hivemind-setup` exposes exactly three actions — `health`, `next`,
  `choose`. `health` and `next` are static reads with zero writes and zero
  engine spawns; `choose` remains the only mutation and persists settings
  only when a setting actually changes. `status`, `verify`, `probe` and
  `preflight` leave the public surface; engine checks run through
  `hivemind-doctor` under its existing consent guard.

### Release process

- Private CI verifies and publishes the same frozen tarball. npm
  provenance is not claimed for private source. Publishing is separate
  from owner UAT.

## 0.3.0

- Ships the OpenCode 2.1.2 / OpenTUI 0.6.6 compatibility repair as a
  published release: the hosted route no longer blanks on hosts bundling
  `@opentui/core 0.6.6`, whose syntax constructors require the renderer's
  resource owner. The old 0.5.x call shape is still used when the host
  exposes no owner, so one build serves both generations. Published `0.2.2`
  and the `testing` tag `0.2.2-test.5` predate this repair.
- Fixes first-run bind: a retired `delegate.devin.thinking` key in a saved
  config document no longer blocks a first bind, and the armed
  config-defect notice now survives the bind's log reset and the load's
  cwd-retry reset instead of being silently dropped.
- Adds the Freebuff delegate Harness (`freebuff-native`): a task delegated
  with `harness: "freebuff"` runs in a genuine native child session driving
  the pinned Freebuff SDK. The compiled pinned-source artifact ships inside
  the package (`vendor/freebuff-sdk/dist/index.mjs`, Apache-2.0 with its
  LICENSE and NOTICE), resolves package-relative behind a recorded-digest
  gate, and runs against eight declared runtime dependencies. The lane is
  deny-only: every tool is denied, it never auto-enables, and it never
  takes a rank fallback — explicit owner opt-in is the only admission.
- The Freebuff credential resolves from `CODEBUFF_API_KEY` only — never
  argv, never the Freebuff CLI's keychain item. The credential egress fence
  permits a first-party HTTPS endpoint or loopback only and refuses before
  any Authorization header is attached. The live entitled turn is
  **unproven**: no call with a real `CODEBUFF_API_KEY` has been driven, so
  live use requires an entitled key and remains unverified.

## 0.2.2

- Fixes the crash that blanked the hosted route on OpenCode 2.1.1: the host
  bundles `@opentui/core 0.6.6`, whose syntax constructors require the renderer's
  resource owner. The old 0.5.x call shape is still used when the host exposes no
  owner, so one build serves both generations.
- Two publish attempts (`test.2`, `test.4`) were staged first and only became
  downloadable after the registry finished replicating them. The registry account
  publishes with a legacy 2FA-bypass token, which npm now restricts by staging
  versions instead of accepting them directly, so a version can report success
  while its tarball is briefly unavailable. CI publishes only on manual dispatch.

## 0.2.2-test.3

- Republished as `0.2.2-test.3` because the `0.2.2-test.2` tarball was not yet
  downloadable when that version was tagged; it replicated later. Prefer the
  `@testing` tag or a version whose tarball resolves.
- The installer now reports the version it actually ships. It previously carried
  a hardcoded `0.2.1` string.

## 0.2.2-test.2

- Testing prerelease for external-machine acceptance. Publishes under the
  `testing` dist tag so `latest` keeps pointing at `0.2.1` until the owner
  accepts the behaviour UAT.
- Carries the landed disable policy: a disabled or thinking-refused harness
  refuses new foreign work at the shared config-write owner, not only at the
  management route, while inspection and running turns survive.
- Carries the child-session projection: foreign subagents appear as OpenCode
  children with durable lineage, and their recorded rows become visible after
  the child's first turn.

## 0.2.1

- Rename the published CLI to `bin/hmoc-steward-acp.mjs`. The npm file list no
  longer shows the old `hivemind-steward-oc-devin` name.
- Rewrite the README as the page agents actually read: install, one-time setup,
  daily use, health, requirements, failure recovery, and safety. English and
  Vietnamese stay side by side.
- Add a support section pointing at the project portal, Ko-fi and Buy Me a
  Coffee. Donations are optional and unrelated to installation.
- Keep the plugin id and its `config/delegate` namespace unchanged so saved
  setup survives the package rename.

## 0.2.0

- Compile the npm TUI with the Solid transform before packing. The exported
  `dist/tui.js` loads from `node_modules` without React or repository JSX config.
- Check the extracted npm package by opening a hosted view and rendering a
  streamed reply from the deterministic ACP test agent.
- Keep the saved setup when unchanged, allow explicit setting changes, and
  finish setup when foreign model defaults are selected.
- Install from npm through OpenCode. GitHub is the front page and user guides,
  not an alternative installation source. Correct both language guides for
  model variants, ACP authentication and supported managed server bundles.
- Advanced tools still have direct schemas. Code Mode thinning and a dedicated
  TUI setup wizard are deferred, not claimed as shipped.

## 0.1.0

Initial npm release. Registry readback now confirms `0.1.0` is published.
Its raw TSX package entry can fail with a missing React import; use `0.2.1`.

Onboarding is now persistent and one-step:

- `hivemind-setup {action:"health"}` is the only start-of-use check: one
  static read (filesystem stat + KV read + option parse; zero spawns, zero
  writes) answering `ready`, `action-required` or `blocked` with the one
  remedy. The stored `config/delegate` document is the receipt, so a ready
  setup is never re-walked at session start.
- `/hivemind-setup` asks one question per setting with the host `question`
  tool, in English or Vietnamese, and only runs the doctor, install/sign-in
  or an opt-in probe when health names them.
- The installer accepts `--scope global|project`; entries append after
  existing plugins so a later plugin can override an earlier one, and
  conflicting scopes refuse before any write.
- README and quickstart lead with a plain-language English/Vietnamese
  walkthrough of what you type, what you need and what persists.

Initial public drop of the OpenCode V2 plugin: `/devin` and `/antigravity`
hosted routes with live ACP streaming, session picker and session swap,
permission cards, `@file` mentions, dock overlays, palette commands, and the
`hivemind-delegate`, `delegate-devin`, `devin-children`, and `hivemind-doctor`
agent tools (legacy `devin_run` / `devin_session` retained).

Notable hardening in this drop:

- `auto_approve` on the delegation tools now defaults to **false** and picks
  permission options by label semantics — deny-shaped labels are never
  auto-selected.
- `@` mention containment resolves symlinks before the cwd check.
