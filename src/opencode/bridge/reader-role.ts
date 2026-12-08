import { isAbsolutePathToken } from "../../cross-os-platform"
import type { BridgeTarget } from "./directive"
import type { BridgeAgentRow, BridgeCatalog, BridgePermissionRule } from "./request"

/**
 * MH-47 / REQ-HARN-15/27: the closed reference-reader qualification. This is
 * a structural normalform check over facts the host returned — never a
 * permission evaluator, never a wildcard interpreter, and never authority.
 * The host authorizes every executed action; an ambiguous or absent fact
 * fails closed.
 *
 * Host semantics (v2.1.4, tag 68bc26b7): `Permission.evaluate` resolves
 * `rulesets.flat().findLast(...)` — LAST match wins — over the effective
 * agent ruleset `[defaults, config permissions, role rules]` merged by the
 * config-agent plugin, with session rules appended after. The role file's
 * own `*:*` deny is therefore a RESET: every earlier rule is dead against
 * it, so qualification never enumerates host defaults or globals — it only
 * audits the tail the host can actually reach. The reset must come BEFORE
 * the scoped grants; the same deny as a trailing rule reads nothing.
 */

export const REFERENCE_ROOTS_UNAVAILABLE = "reference-roots-unavailable"

export type ReaderDefect =
  | "mode"
  | "model-unset"
  | "model-foreign"
  | "model-not-native"
  | "facts-missing"
  | "session-widening"
  | "ruleset-shape"
  | "resource-scope"

const READ_GRANT_ACTIONS: ReadonlySet<string> = new Set(["read", "external_directory"])

const isReset = (rule: BridgePermissionRule): boolean =>
  rule.action === "*" && rule.resource === "*" && rule.effect === "deny"

// Host `Wildcard.match` normalizes `\\` to `/` on both sides; containment
// compares the same normalized lexicals. A `..` segment is a lexical escape
// no declared root may absorb. An empty base would match every absolute
// resource — refuse it outright; a `"."` root (the project root declared as
// a reference) covers only resources the HOST platform treats as relative:
// a win32 drive/UNC/`~` token never starts with `/` yet is absolute, and a
// POSIX `C:` segment is a genuine relative directory.
const withinDeclared = (resource: string, roots: readonly string[], platform?: string): boolean => {
  const normalized = resource.replaceAll("\\", "/")
  if (normalized.split("/").includes("..")) return false
  return roots.some((root) => {
    const base = root.replaceAll("\\", "/").replace(/\/+$/, "")
    if (base === "") return false
    if (base === ".") return !isAbsolutePathToken(resource, platform)
    return normalized === base || normalized.startsWith(`${base}/`)
  })
}

const rulesetDefect = (rules: readonly BridgePermissionRule[], roots: readonly string[], platform?: string): ReaderDefect | "qualified" => {
  const reset = rules.findLastIndex(isReset)
  if (reset === -1) return "ruleset-shape"
  let reads = 0
  for (const rule of rules.slice(reset + 1)) {
    // A post-reset deny only narrows — the host's own BrowserPlugin appends
    // a trailing `{browser:* deny}` availability marker to every agent, so
    // refusing denies here would dead the reader on every detached host.
    if (rule.effect === "deny") continue
    if (rule.effect !== "allow") return "ruleset-shape"
    if (!READ_GRANT_ACTIONS.has(rule.action)) return "ruleset-shape"
    if (!withinDeclared(rule.resource, roots, platform)) return "resource-scope"
    if (rule.action === "read") reads += 1
  }
  return reads === 0 ? "ruleset-shape" : "qualified"
}

export const qualifyReaderRole = (input: {
  readonly agent: BridgeAgentRow
  readonly catalog: BridgeCatalog
}): ReaderDefect | "qualified" => {
  const { agent, catalog } = input
  if (agent.mode !== "subagent") return "mode"
  const model = agent.model
  if (model === undefined) return "model-unset"
  if (
    agent.permissions === undefined ||
    catalog.references === undefined ||
    catalog.parentSessionRules === undefined ||
    catalog.agents === undefined ||
    catalog.models === undefined
  ) return "facts-missing"
  if (catalog.profiles.some((profile) => profile.provider === model.providerID)) return "model-foreign"
  if (!catalog.models.some((row) => row.enabled && row.providerID === model.providerID && row.id === model.id)) return "model-not-native"
  if (catalog.parentSessionRules.length > 0) return "session-widening"
  return rulesetDefect(agent.permissions, catalog.references, catalog.platform)
}

const READER_REMEDY: Readonly<Record<string, string>> = {
  "reader-target-invalid": "a reference read must target a named {agent:<id>} role",
  "reader-model-override": "the reader's configured native model is authoritative — drop the caller model",
  "reader-unqualified":
    "the named role is not a qualified read-only reference reader — configure a scoped mode:subagent role with an explicit native model and a deny-reset ruleset limited to declared-root reads",
  "bridge-disabled": "the delegate bridge is disabled for this binding — it cannot deliver a result back into this session",
  "target-outside-grant": "the named role is outside this binding's delegate grant",
  "target-unknown": "the named role is not advertised in the host agent catalog",
  "tool-not-advertised": "the host did not register the subagent builtin required for native-role delegation",
  "model-not-advertised": "the requested model is not advertised by the host",
}

const READER_DEFECT_DETAIL: Readonly<Record<ReaderDefect, string>> = {
  mode: "role mode is not subagent",
  "model-unset": "role has no configured model",
  "model-foreign": "role model resolves to a foreign harness provider",
  "model-not-native": "role model is not an enabled host-native model",
  "facts-missing": "host permission facts are unavailable (role rules, declared roots or parent session rules)",
  "session-widening": "the native parent session carries its own permission rules",
  "ruleset-shape": "the effective ruleset is not a *:* deny reset followed only by scoped read/external_directory grants",
  "resource-scope": "a grant reaches outside the declared reference roots",
}

const READER_DEFECT_DETAIL_MAP: ReadonlyMap<string, string> = new Map(Object.entries(READER_DEFECT_DETAIL))

export const readerOutcomeNote = (reason: string, target?: BridgeTarget, detail?: string): string => {
  const remedy = READER_REMEDY[reason] ?? "the reference request was refused before dispatch"
  const defect = detail !== undefined ? ` (${READER_DEFECT_DETAIL_MAP.get(detail) ?? detail})` : ""
  const targetText = target?.kind === "agent" ? ` for agent:${target.agent}` : ""
  return `[bridge] ${REFERENCE_ROOTS_UNAVAILABLE}: ${reason}${targetText}${defect} — ${remedy}`
}
