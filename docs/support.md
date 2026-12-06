# Support and safety reference

English is canonical. The [Vietnamese support snapshot](./support.vi.md) is not kept in sync.

This reference covers what to check when a Harness does not work, where authentication lives, how permission asks are mediated, what cancellation and restart guarantee, and which platform limits still apply.

---

## 1. Diagnose a failure

Start with the model picker and the exact error text. The plugin publishes rows only from validated evidence, so an empty catalog is a fact about the probe, not a reason to guess a model id.

| Symptom or error | Cause | Remedy |
|---|---|---|
| A provider lists only `nd-delegate` | No validated `catalog-evidence/<harnessId>` document: the Harness was recorded as signed out, startup discovery failed or timed out, or discovery was disabled. | Confirm the vendor sign-in and that the ACP executable resolves, then restart the host process so discovery runs at plugin load. Check that `HMOC_STEWARD_STARTUP_DISCOVERY` is not set to `off`. |
| Launch failure naming a checked path | `harnesses.<id>.bin`, `DEVIN_BIN`, `AGY_ACP_BIN`, `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `CURSOR_AGENT_BIN`, or `COPILOT_ACP_BIN` names a missing or non-executable file, or a bare command is not on `PATH`. A selected candidate never falls through to another source. | Fix that value, or unset it so the next candidate applies. |
| Antigravity refuses with no ACP server | No explicit override is set, `agy` was not found on `PATH` or standard home locations (`~/.local/bin/agy`, Windows equivalents), and no verified managed `agy_acp_server.par` (macOS) or `agy_acp_server.exe` (Windows) `1.4.3` fallback is installed (or a pinned binding's recorded `harnessPolicy.acpBinary` is missing or fails verification). | Install `agy` so `agy acp` resolves by default, install the verified managed `agy_acp_server.{par,exe}` `1.4.3` fallback, or point `AGY_ACP_BIN` or `harnesses.antigravity.bin` at a valid ACP executable. |
| `Failure class: "auth"` or a recorded `signed-out` | The vendor session expired, or a delegated turn observed an authentication failure. | Sign in with the vendor's own tooling (`devin auth login`, Antigravity CLI login, `claude auth login`, `cursor-agent login`, GitHub Copilot OAuth) or configure harness-scoped credentials in TUI `/acp-harnesses` / Desktop `Settings / ACP Harnesses`. |
| `Failure class: "quota"` | The vendor account hit its billing or usage limit. | Check the account quota. Retries stop instead of looping. |
| Model reported unavailable | The id is not in that provider's published catalog, or the variant is not advertised for that model. | Pick a published model or variant, or use `nd-delegate` to keep the foreign default. |
| Plugin load refused naming an option | A malformed plugin option, or an unknown key inside `harnesses.<id>` other than active `bin`, `bridge`, or `runtimeVariant` (note: the retired `models` key logs a startup warning and is ignored rather than refusing load). | Remove the offending key named in the error. Model selection belongs in OpenCode. |
| `provider-collision` | Another plugin already owns one of the registered provider ids (`devin`, `antigravity`, `claude-acp`, `cursor`, `github-copilot-acp`) in this workspace. | Disable the other plugin for that workspace. Steward refuses to replace it or install hooks on it. |
| A child pauses on continuation | The Harness does not advertise `session/load`, or the bound foreign session lives in another account or store. | Continue on the account that created it, or start a new child. A cross-account resume is refused by name rather than silently replaced. |

---

## 2. Authentication and the vendor boundary

The plugin keeps a strict vendor-auth-only boundary:

- **No credential extraction or storage.** It never reads, extracts, imports or stores Keychain items, SQLite databases, OAuth tokens, API keys or account emails. Authentication state lives in the vendor's own store.
- **No silent sign-in on startup.** Startup discovery never calls the ACP `authenticate` handshake automatically. Operator sign-in belongs to each vendor CLI (`devin auth login`, Antigravity CLI, `claude auth login`, `cursor-agent login`, Copilot OAuth) or explicit operator-initiated R4 connect flows.
- **An opaque `authEpoch`.** For a Harness with plugin-driven sign-in (`pluginSignIn: true`), an authentication failure or account change advances an opaque generation counter and updates recorded sign-in state. Catalog evidence stamped under an older epoch stops publishing; it is never reused as if the account were the same.
- **Options are not a secret store.** Never put credentials in plugin options or prompts. The parser refuses known credential-shaped keys, which is not detection of every possible secret.

---

## 3. Permissions

- **A foreign ask is a host ask.** A `session/request_permission` from the Harness is asserted through your OpenCode permission pipeline. Configured rules, saved verdicts and explicit denies keep their meaning, and a deny is final.
- **No plugin-level authorizer.** There is no per-Harness permission policy, no approval option and no consent step. A key that used to select one refuses the load.
- **The Harness keeps its own tool policy.** A new unrestricted conversation runs under the selected executable's own global-plus-project rules, read from the session working directory. Steward writes no permission mode at start or reattach.
- **Restrictions are enforced before the effect.** An explicit host restriction is enforced before the foreign action, or refused before the prompt is sent.
- **CodeMode needs both gates.** A call inside `execute` needs the host's outer `execute` permission and the named leaf tool action. Allowing a foreign permission card grants neither.

---

## 4. Cancellation, restart and recovery

- **Cancellation.** Aborting a turn sends `session/cancel` to the bound foreign session and waits for settlement before ownership is released. A turn that never settles is reported rather than abandoned silently.
- **Honest tool settlement.** A foreign tool call still open when the turn ends settles with an explicit missing-terminal error. The plugin never invents a successful result, and it emits no synthetic reasoning for a Harness that sent none.
- **Bindings.** Each child records its binding under its own session id. Continuing the child re-attaches through `session/load` and inspects the replayed history; a matching prompt echo proves the turn was accepted, so the prompt is not sent twice.
- **No duplicate prompt on reconnect.** Recovery continues on the same foreign trajectory instead of minting a replacement session.

---

## 5. Platform and Harness limits

- **Registered Harnesses.** Devin (`devin`), Antigravity (`antigravity`), Claude Agent ACP (`claude-acp`), Cursor (`cursor`), and GitHub Copilot (`github-copilot`). Freebuff stays quarantined under `legacy/` and a retired or quarantined provider namespace is refused by name.
- **Antigravity launch precedence and managed fallback.** Steward resolves `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy` on `PATH` or standard home locations (`~/.local/bin/agy` on macOS and Windows equivalents, launching `agy acp` by default). Only when no explicit override is set and `agy` is absent does it fall back to the verified managed `1.4.3` artifact (`agy_acp_server.par` for macOS arm64/x64 and `agy_acp_server.exe` for Windows arm64/x64). On Linux, `antigravityInstallOffer` offers the `1.5.2` archive-only package (`archive-only-unmeasured`: archive SHA-256 only, no measured member digests), so automatic `managedInstallFor` fallback is omitted there; launch an explicit `AGY_ACP_BIN` or `harnesses.antigravity.bin` binary (or `agy acp`) instead, and note that an explicit path does not by itself prove platform compatibility.
- **Separate identities for `agy acp` and managed `agy_acp_server.par`.** The standalone Antigravity CLI (`agy acp`) and the managed `1.4.3` `agy_acp_server.par` artifact keep independent identities and catalogs. Existing pinned bindings keep their recorded `harnessPolicy.acpBinary` rather than switching silently to a different binary.
- **Harness management and native `/connect` integration.** OpenCode owns the session interface, the model picker, the session list, and native multi-account `/connect` (`opencode auth login`, TUI `/connect`, Desktop `Settings / Providers`). Optional management surfaces — TUI `/acp-harnesses` (`steward.acp.harnesses`, aliases `/harnesses`, `/acp`) and Desktop GUI `Settings / ACP Harnesses` (`steward-acp-harnesses`), backed by `STEWARD_PROVIDER_RPC` — stay synchronized with native `/connect` account state while exposing health, binary overrides, bridge modes, runtime variants, and harness-scoped environment variables.
- **The builtin tool is the delegate.** Child delegation uses OpenCode's own `subagent` tool with `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"`. The plugin adds the agents and models; it does not add a second delegation tool.
- **Install channel.** The package installs from npm. The public repository is documentation, not an installation channel.

---

## 6. Related guides and security reporting

- Installation, first Harness turn and free-model privacy guidance: [Quickstart tutorial](./quickstart.md) ([Vietnamese snapshot](./quickstart.vi.md))
- Startup discovery, model selection, child sessions and permissions: [Operations guide](./operations.md) ([Vietnamese snapshot](./operations.vi.md))
- Vulnerability reporting and threat model: [SECURITY.md](../SECURITY.md)
- Project overview, roadmap, glossary and release notes: [README.md](../README.md), [PROJECT.md](../PROJECT.md), [ROADMAP.md](../ROADMAP.md), [GLOSSARY.md](../GLOSSARY.md), [CHANGELOG.md](../CHANGELOG.md)
