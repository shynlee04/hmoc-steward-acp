# Operations guide

English is canonical. The [Vietnamese operations snapshot](./operations.vi.md) is not kept in sync.

This guide covers how the plugin behaves while you work: what registers at load, how model and effort selection stays honest, how child sessions continue and cancel, who owns permissions, and what survives a restart.

---

## 1. What registers at plugin load

`setupDelegation` admits the host first. It refuses to register when a required host contract is missing — `provider.transform`, `provider.reload`, `agent.transform`, `aisdk.hook`, `session.hook`, `session.get`, `session.prompt`, `permission.assert`, `storage.get`, `storage.set`, `event.subscribe` or `tool.hook` — and the error names the missing contract.

Then, for each active Harness:

- A provider per active Harness: `devin`, `antigravity`, `claude-acp`, `cursor`, and `github-copilot-acp` (for Harness `github-copilot`, leaving OpenCode's built-in `github-copilot` provider untouched; Freebuff stays quarantined). Each one publishes the Foreign-default route row plus the model rows its scoped catalog evidence proves.
- A subagent-role agent: `devin-delegate`, `antigravity-delegate`, `claude-acp-delegate`, `cursor-delegate`, and `github-copilot-delegate`, bound to that provider's sentinel model.
- A language hook, so a host request for that provider is served by the foreign ACP session instead of a host model.
- Session hooks for model requests, retry decisions, context projection, compaction and model resolution.
- An `execute.before` guard on the builtin `subagent` tool that refuses a retired or quarantined provider namespace and names the canonical replacement.

Optional dedicated ACP Harnesses management surfaces (`steward.acp.harnesses` / `/acp-harnesses` in TUI and `Settings / ACP Harnesses` in Desktop GUI via `STEWARD_PROVIDER_RPC`, isolated from OpenCode's native Provider OAuth) allow inspecting health, binary overrides, bridge modes, runtime variants, and harness-scoped environment variables without adding any init/doctor prerequisite.

---

## 2. Choose a model and effort

A selection is `provider/model[#variant]`. The provider prefix is the Harness id; the model id is the vendor's own id, never a re-encoded alias.

- **Published rows come from evidence.** Startup discovery opens one `session/new` per signed-in Harness, sends zero `session/prompt` frames, and writes `catalog-evidence/<harnessId>` when the server carries a real model catalog. Rows appear only from a validated, scope-stamped document.
- **The stamp is checked on every projection.** The document is stamped `(harness, acpBinary, authEpoch, cwd, observedAt)`; the provider inventory reads the `(harness, acpBinary, authEpoch)` lens, so a changed executable, an auth change or stale bytes withdraw rows instead of publishing them.
- **Effort is the variant, not a separate setting.** When an advertised model carries effort choices, they publish as variants, and `devin/<model>#<effort>` selects one. There is no plugin-level thinking key.
- **The foreign-default route is not a vendor model.** `nd-delegate` leaves the concrete choice to the foreign session and claims no model id, effort or capability. With no usable evidence it is the only row a provider publishes.

Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip discovery for one process. A skipped or failed probe publishes no new rows; it never falls back to a guessed catalog.

---

## 3. Child sessions, continuation and cancellation

- **Child start.** The builtin `subagent` tool with `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"` creates a real OpenCode child session. Pass `model` to pin a published model; omit it to keep the foreign session's own default.
- **Asynchronous execution.** OpenCode `v2.4.5` runs builtin `subagent` children asynchronously in the background, returning immediately with the `sessionID` and notifying the parent when each child finishes. Independent children may overlap concurrently.
- **Session ownership & prompt queueing.** `SessionOwnershipRegistry` separates active in-flight turn leases (including foreground subagents and `ses_fsub*` replay channels) from persisted trajectory bindings, downgrading conflicting mid-turn steers to `"queue"` cleanly and evicting stale driver caches on harness or native-provider switches.
- **Continuation.** Pass the child's `sessionID` to continue the same conversation. The driver re-attaches to the bound foreign session with `session/load` when the Harness advertises that capability; otherwise it reports the binding as paused instead of inventing a second session.
- **Cancellation.** Aborting the parent turn sends `session/cancel` to the bound foreign session and waits for the turn to settle before releasing ownership. A settlement that never arrives is reported, not hidden.
- **Foreign subagent calls.** When the foreign agent runs its own internal subagent with verified wire or disk-correlated child identity and parentage (for example Devin `run_subagent` or Antigravity detached `invoke_subagent`, `swarm`, or `run_workflow` sessions), the plugin materializes a real OpenCode child under the delegated session so the call and its child progress stream into the stock session tree; for detached Antigravity subagents, the parent's outer spawn-ack part is held until child settlement rather than showing an instant checkmark while the child is still running. Uncorrelated tool calls stay outer observation cards only.

---

## 4. Permissions and host policy

- **Your rules decide.** A foreign `session/request_permission` ask is asserted through your host permission pipeline. Configured rules, saved verdicts and an explicit deny keep their normal meaning; an explicit deny always wins.
- **The plugin adds no permission knob.** There is no per-Harness authorizer, no approval option and no consent envelope. A key that used to select one refuses the plugin load by name.
- **The Harness owns its own tool policy.** A new unrestricted conversation keeps the selected executable's own global-plus-project policy, read from the session working directory. Steward writes no permission mode at start or reattach.
- **An explicit host restriction is enforced or refused.** When you do restrict a capability, the plugin enforces it before the foreign effect, or refuses before sending the prompt. It never treats a vendor policy as proof of an intent it cannot verify.
- **Tool results are recorded as the Harness reported them.** A foreign tool call that is still open when the turn ends settles with an explicit missing-terminal error; the plugin does not invent a success result or a fake thought.

---

## 5. History, compaction and restart

- **The transcript is the host's.** Messages, tool parts and diffs live in the OpenCode session. The plugin projects the host context into the foreign prompt so the foreign agent sees the same conversation, including system text and skill rows.
- **Compaction stays in the host with barrier-aware rotation.** When OpenCode compacts a session (`/compact`), warm ACP peers that advertise native or `/compact` compaction sync in place via `compaction-sync` and record `lastSyncedBarrierID` (`stewardCompaction` metadata) on the binding; when OpenCode compacts natively or on an unsupported/cold peer, Steward detects the unsynced `lastSyncedBarrierID` barrier and rotates cleanly onto a fresh foreign trajectory seeded with the compaction summary and post-barrier turns while archiving the prior row under `switched-out/`.
- **Bindings survive a restart.** A child's binding is stored under its own session id, partitioned into Steward-owned trajectories and foreign-observed (`ses_fsub*`) children. Continuing a Steward-owned child after a restart re-attaches to the same foreign conversation via `SessionOwnershipRegistry`-coordinated loading; a store or account mismatch is refused with a named error instead of starting a replacement session.
- **The scope stamp is the only cache.** Catalog rows ride a document of type `CatalogEvidence`; nothing else about a foreign session is cached as truth.

---

## 6. Executable options and the bridge

Active options per Harness (`harnesses.<id>`):

| Option | Effect |
|---|---|
| `harnesses.devin.bin` | The Devin ACP entrypoint. Outranks `DEVIN_BIN`; a bare command resolves on `PATH`. |
| `harnesses.antigravity.bin` | Explicit Antigravity ACP override. Precedence is `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy` on `PATH` or standard home locations (`~/.local/bin/agy`, Windows equivalents, launching `agy acp` by default), then verified managed `agy_acp_server.{par,exe}` (`1.4.3`) fallback when `agy` is absent; existing pinned bindings keep their recorded `harnessPolicy.acpBinary`. |
| `harnesses["claude-acp"].bin` | Explicit Claude Agent ACP override (`CLAUDE_ACP_BIN` / legacy `CLAUDE_CODE_ACP` outrank when env-first); legacy `harnesses.claude.bin` emits a startup deprecation warning and maps cleanly onto `claude-acp`. |
| `harnesses.cursor.bin` | Explicit Cursor ACP override (`CURSOR_AGENT_BIN` outranks when env-first). Unverified remote auto-download is refused; only verified local `cursor-agent` runs (`CS-SEC-03`). |
| `harnesses["github-copilot"].bin` | Explicit GitHub Copilot ACP override (`COPILOT_ACP_BIN` outranks when env-first). |
| `harnesses.<id>.runtimeVariant` | `"cli" \| "language-server"` (used by `github-copilot` to choose primary `@github/copilot@1.0.119 --acp` vs `@github/copilot-language-server@1.576.0 --acp`). |
| `harnesses.<id>.bridge` | `boolean \| "same-provider" \| "same-provider-auto"`, default `true` when omitted. Controls the callback grant described below. |

- A selected candidate that does not resolve fails alone; the plugin never falls through to a different source.
- By default (`true`), cross-provider bridging enables calling OpenCode agents across providers through builtin `subagent`; `"same-provider"` restricts targets to `"self"` and same-provider agents, `"same-provider-auto"` activates only when same-provider non-primary custom agents exist, and `false` acts as an explicit fail-closed kill-switch.
- When enabled, that Harness's session may call back into OpenCode through the builtin `subagent` tool with the `delegate` capability only. A session at the configured depth bound, or with unreadable parentage, receives no active capability. The grant is minted at binding creation and frozen, so a toggle affects new bindings only and never rewrites a stored record.
- An unknown top-level option key is tolerated. Inside `harnesses.<id>`, `bin`, `bridge`, and `runtimeVariant` are active options; the retired `models` key logs a startup warning and is ignored, legacy `harnesses.claude` warns and maps to `harnesses["claude-acp"]`, while any other unknown key refuses the plugin load by name.

---

## 7. Related guides

- Installation, first Harness turn and the `opencode/big-pickle` privacy notice: [Quickstart tutorial](./quickstart.md) ([Vietnamese snapshot](./quickstart.vi.md))
- Failures, authentication, recovery and platform limits: [Support and safety reference](./support.md) ([Vietnamese snapshot](./support.vi.md))
- Repository overview, glossary and security policy: [README.md](../README.md), [PROJECT.md](../PROJECT.md), [ROADMAP.md](../ROADMAP.md), [GLOSSARY.md](../GLOSSARY.md), [SECURITY.md](../SECURITY.md)
