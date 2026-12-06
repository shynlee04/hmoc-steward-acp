# Glossary (Shared Kernel)

Canonical cross-cutting terms for `hmoc-steward-acp`. Resolve a term here before coining a synonym.

This repository uses a multi-context domain glossary (Decision 175, superseding Decision 78). Terms scoped to one architectural tier live beside their owning code; browse `GLOSSARY-MAP.md` in a source checkout to navigate all bounded-context glossaries:

- `src/protocol/GLOSSARY.md` (12 terms) — ACP v2 Preview canonical spine, v1 translator, wire states, MCP-over-ACP, and prompt resource references.
- `src/core/GLOSSARY.md` (33 terms) — Harness-neutral catalog/selection codecs, discriminated owned/foreign-observed bindings, creation/applied settings, trajectory transition planning, and pure permission policy/scope.
- `src/harnesses/GLOSSARY.md` (14 terms) — Harness Profiles, Wire dialects, engines, delegated mode, Harness-owned policy, vendor plan mode, and version posture.
- `src/opencode/GLOSSARY.md` (51 terms) — Provider driver runtime, active turn ownership vs persisted bindings, switching, unified attach/mint pipelines, quota failover, seeding, post-admit steering, foreground-subagent queueing, compaction sync, checkpoints/folds, host permission cards, client fs takeover, observations, foreign subagents, and delegation bridge.
- `src/delegation/GLOSSARY.md` (21 terms) — Server composition, provider/agent registration, shared session ownership registry, dispatch cells, work events, and install/repo scopes.
- `legacy/GLOSSARY.md` (56 terms) — Quarantined historical Hosted Lane, legacy setup/settings/slot, and Freebuff terminology.

## Harness and wire

**ACP agent** — software that accepts Agent Client Protocol requests and
drives agent turns, including its own tool execution and session history.
Distinct from a model provider, which supplies model calls.
_Avoid_: "ACP model" (confuses an agent with the model it uses).

**Harness** — one ACP agent product this plugin integrates with, identified by
a stable Harness ID. The active runtime registers Devin (`devin`), Antigravity
(`antigravity`), Claude Agent ACP (`claude-acp`), Cursor (`cursor`), and GitHub
Copilot (`github-copilot`). Freebuff keeps source descriptors and stored data
for later reviewed work, but remains quarantined and does not register in the
runtime or installer. A Native child belongs to exactly one Harness for its
whole life. The spelling of its OpenCode **Provider ID** is not its identity.
_Avoid_: "platform" or "backend" in code and specs.

**Provider ID** — the name OpenCode uses to address a Harness's native
provider. It is the provider component of a **Native model reference**, not
a vendor model ID, Harness ID, account, or foreign session ID.

**Trajectory** — the recorded context and ordered events of an agent
conversation. A harness may call the conversation a session or use another
name.
_Avoid_: "transcript" when context and non-message events are also meant.

**Continuation** — reopening a foreign session that exists in its Harness's
store through the shared `attachForeignSession` primitive. The negotiated
dialect determines the attach method: `session/load` in v1, `session/resume` on
an opted-in v2 connection, followed by ADR-014 cold-load reassertion when the
peer reverts to defaults.
_Avoid_: "resume" alone when the distinction between lane-remount and
cross-client reload matters; say "lane remount" for the TUI navigation case, and Child continuation for
another turn on a Native child.

**Compaction rotation** — rotating a bound session to a fresh seeded **Foreign
trajectory** (`switchCause: "compaction"`, preserving the replaced binding under
`switched-out/`) when a newer completed host compaction barrier exists that was
not executed in-place on the bound foreign peer (covering unsupported warm
peers, cold bindings, native-model compactions, and `"compaction"` agent
overrides, ADR-016).
_Avoid_: "silent compaction" or "boilerplate pendingCompaction".

**Synced compaction barrier** — a completed OpenCode compaction barrier
(`SessionMessage.CompactionCompleted`, including foreign native server-side
compactions carrying `providerContext.messages` / `native.messages`) recorded as
`lastSyncedBarrierID` (or correlated via `metadata.stewardCompaction`) on an
**Owned trajectory binding** so subsequent turns know whether the bound foreign
session already holds that compacted state (ADR-016).
_Avoid_: "inert compaction row" or "pendingCompaction".

**Legacy quarantine** — moving frozen Harness source and test files out of the
active tree, default test discovery and npm payload into `legacy/` while
preserving stored data and opt-in legacy test execution (`bun run test:legacy`).
_Avoid_: "deletion" (source and user data are preserved), "active fallback".

## Native delegation and catalog

**Delegation** — handing work from an OpenCode parent to a Harness. Native
delegation uses a genuine host child requested through OpenCode's unchanged
builtin `subagent`. The host owns the child's identity and topology. Custom
delegate wrappers and `devin_session` are quarantined legacy surfaces.
_Avoid_: "handoff" (reserved for document handoffs between agent sessions).

**Builtin subagent** — OpenCode's native child-creation tool. It is the only
active Steward child carrier. `devin-delegate`, `antigravity-delegate`,
`claude-acp-delegate`, `cursor-delegate`, and `github-copilot-delegate` name
host agent roles selectable by this tool, not Steward-registered tools.
_Avoid_: "delegate facade", "child-status tool".

**Native child** — an OpenCode child session carrying a `parentID` and
presented through the host's own viewer and job controls. It is created through
builtin `subagent`, distinct from a parentless **Native root session**. Child
versus root placement is a host session identity and topology distinction, not
a permission grant.
_Avoid_: "subagent session" (collides with in-stream subagent entries),
"child lane", "root session".

**Native root session (parentless OpenCode session)** — a genuine parentless
OpenCode session (`parentID` absent, covering both top-level main sessions and
host-created forks) that selects a **Native model reference** and runs
in the host's primary session surface rather than as a
**Native child** or **Hosted session**. Root versus child placement is a host
session identity and topology distinction only, not a permission or mode grant,
and is distinct from the foreign Harness's **Native trajectory**; its persisted
association is a **Root binding** at `root-bindings/<sessionID>`, distinct from
any child-only **Child binding**. (2026-10-31 disambiguation: REQ-NDEL-01/11's
"native/main session" wording names the *Devin-side* concept — the foreign
Harness's own **Foreign native trajectory**, i.e. its Native trajectory — not
this parentless-OpenCode-session term.)
_Avoid_: "native trajectory" or "foreign main session" (those refer to the
Harness's own session storage and UI — the **Foreign native trajectory**),
"hidden child", "hosted session".

**Primary-agent mode switch** — an explicit host agent transition between
`"plan"` and any primary non-`"plan"` execute OpenCode agent (`build`, `ultra`,
`orchestrator`, etc.) that updates `activeScopePolicy` and executes a confirmed
foreign mode transition symmetrically without treating root/child topology as
a permission grant (ADR-014, ADR-016).
_Avoid_: "role tightening" (reserved for child narrowing / uncovered narrowing),
literal `"build"`-only classification.

**Deferred scope (owner-resolved)** — a feature the owner has explicitly set outside the current acceptance baseline by resolution, reversible by a later owner decision — never silently counted complete and never reported as a permanent accepted feature loss. Foreign-session adoption/picker, vendor slash-command UI (decision 143), and `MH-60` (`REQ-HARN-30` media delivery, decision 149) are deferred scope under Plan 18; per ADR-014 (`ADR-F`), published `capabilities.input` stays strictly gated to `["text"]` until end-to-end Steward media wire transport lands.
_Avoid_: "accepted loss", "cut", "dropped" (all imply permanence).

**Held requirement** — a live planned requirement whose landing waits on an external held dependency (another held lane or upstream work), distinct from Deferred scope: held work still counts inside its required-acceptance set, so every gate requiring that set's acceptance stays BLOCKED while it is held/unmet — unless the owner later explicitly narrows or defers it (as decision 149 moved `MH-60` media delivery into Deferred scope while Freebuff and non-Antigravity next-harness tracks stay held).
_Avoid_: "waived", "out of scope" (a held row is still required), "deferred" (deferral is an owner scope choice; holding is an external dependency).

**Host-contract limitation** — a gap proven in the host's own source contract at a pinned tag, not a product decision and not an undocumented bug: at v2.2.7 (`fedc6f20…`) the root `model` Selection parses `#variant` yet `models.default.set`/`providerDefaultModel` carry no variant slot, so the root default variant is structurally dropped and the object-`variant` form does not repair it. Surfaced to the user as a documented limitation (REQ-SETUP-39's caveat); fulfilled only on surfaces whose contracts carry the value; never repaired by an invented config field.
_Avoid_: "bug", "unsupported feature" alone (name the contract that cannot express it).

**Native model reference** — OpenCode's `provider/model[#variant]`
reference to a projected, evidenced vendor model or **Native model family**.
When present, the variant names an observed effort for that model.
_Avoid_: "SKU" for the whole reference (the provider prefix is host-side).

**Foreign-default route** — the clearly named public selection each Harness
exposes, distinct from its projected observed-vendor model inventory, that
resolves to the foreign session's own default when the caller names no
concrete model. It is a named host selection that leaves the concrete model
choice to the foreign session — never an observed vendor row, and it carries
no vendor model id, effort or capability claim beyond evidence. Distinct from
**Explicit model selection** (a caller's observed `provider/model[#variant]`
request), the private **Execution-driver identity** sentinel (transport
plumbing, never a public selection), and **Foreign session defaults** (what
the session itself advertises).
_Avoid_: "default model" or "catalog row" (it advertises no vendor model),
"sentinel alias", "vendor route".

**Auth generation (`authEpoch`)** — an opaque, monotonically increasing
non-negative integer recorded alongside a Harness's Recorded sign-in state
whenever authentication changes (user-consented sign-in, local sign-out, or an
observed `auth` Failure class). It carries no account email, credential
fingerprint, or vendor token, and marks engines or cached catalog hints from
an older generation as stale.
_Avoid_: "account id", "auth token", "session epoch".

**ACP binary (`acpBinary`) vs. CLI companion (`cliCompanion`)** — the two
independent executable artifacts a Harness may distribute: `acpBinary` is the
stdio ACP server binary the Engine spawns, whereas `cliCompanion` is the
user-facing CLI binary invoked in a terminal. Each carries its own path and
version provenance; a CLI companion is never substituted for an ACP binary.
_Avoid_: "agent binary" alone when both artifacts exist.

**Catalog evidence (`CatalogEvidence`)** — a non-authoritative cached snapshot
of the model, mode, and thinking choices observed from a real `session/new` or
`session/load` catalog, stamped with `(harness, acpBinary, authEpoch, cwd,
observedAt)`. Valid as startup-discovery and provider-projection evidence
while its scope stamp matches the current Harness, binary, Auth generation,
and workspace; runtime creation still validates against the live wire catalog.
The match clause is its Workspace observation scope reading; provider
inventory membership is evaluated separately under Provider catalog scope
(decision 147, 2026-11-15).
_Avoid_: "cached config", "authoritative catalog".

## Verification and release

**Service restart** — restarting OpenCode V2's shared background server with
`opencode service restart`. The server owns sessions, plugins and tool execution;
restarting a terminal client is a different operation. A private `--standalone`
server is distinct from the shared service.
_Avoid_: "restart" alone when client versus service lifetime matters.

**Client restart** — exiting and reopening an OpenCode interface, such as closing
the TUI with Ctrl+C and launching it again. In shared-service mode this does not
by itself restart the background server.
_Avoid_: "service reload" for a client exit and reopen.

**Journey** — a user-visible acceptance path (`VJ-1` through `VJ-8`) proved by
automated fixture checks in `test/journeys/` paired with separate live
installed-host acceptance (decision 95 retired `verify-journeys/` in place). Its
asserting checks identify the exact behavior each verdict establishes.
_Avoid_: "e2e test" (that is the legacy `test/e2e/devin-pty.py` drive),
"scenario" (a fake-acp script, not a journey).

**Product snapshot** — an owned, reproducible build output placed under a
content-digest path. Its digest covers the declared payload (input bytes,
executable modes, lockfile identity); its manifest records External mutable
dependencies, and a digest-path directory it did not emit is unowned —
never adopted or overwritten.
_Avoid_: "build artifact" (no manifest or ownership is implied),
"installed copy".

**External mutable dependency** — a dependency recorded in a Product
snapshot's manifest whose current bytes lie outside the digest's coverage,
such as an installed dependency tree. Recorded for honesty, never claimed
immutable.
_Avoid_: "vendored input" (its bytes are not hashed), "locked dependency"
(lockfile identity is covered; the tree is not).

**Rollback dependency isolation** — the build and verification invariant that a
newly tested or built candidate must never mutate the shared dependency tree
still referenced by an active rollback **Product snapshot**, requiring either
an isolated build tree or explicit decoupling before updating shared
dependencies.
_Avoid_: "in-place upgrade", "shared install".

**Selected candidate** — the single plugin entry a snapshot build or
freshness check operates on at a time; a source-path selection is reported
as such rather than hashed. Distinct from the payload (the digest-covered
input set) and the emitted Product snapshot.
_Avoid_: "payload" (that is the covered input set), "snapshot" (that is
the output).
