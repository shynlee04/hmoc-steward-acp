import { realpathSync } from "node:fs"
import {
  envVar,
  hostMatchIdentity,
  isAbsolutePathToken,
  isWindowsPlatform,
  pathFor,
  resolveCrossOsEnv,
  resolveOsDirs,
  validateFileUriToPath,
  type CrossOsEnv,
} from "../cross-os-platform"
import type { ProtectedAnchors } from "../core/harness-bundle"
import { GENERIC_PROTECTED_ANCHORS, STEWARD_DATA_IDS } from "../core/permission-anchors"
import { scopeWildcardMatch } from "../core/permission-policy"
import { RUNTIME_PROFILES } from "../harness-profile"
import { ALL_PROTECTED_ANCHORS } from "../harnesses/registry"
import type { BridgeCatalog, BridgePermissionRule, BridgeToolRow } from "../opencode/bridge/request"
import { isPlainRecord } from "../protocol/plain-record"

const bridgePermissionRules = (value: unknown): BridgePermissionRule[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const rules: BridgePermissionRule[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry) || typeof entry.action !== "string" || typeof entry.resource !== "string") return undefined
    if (entry.effect !== "allow" && entry.effect !== "deny" && entry.effect !== "ask") return undefined
    rules.push({ action: entry.action, resource: entry.resource, effect: entry.effect })
  }
  return rules
}

// Sensitive host stores are never eligible reader roots even when a config
// happens to declare them as references. Fixed anchors only — no wildcard
// policy, no blanket data-dir ban (the approved `data/repos` checkouts stay
// declarable), no prefix whitelist: exact file/store anchors refuse on
// equality; directory anchors refuse on equality-or-descendant AND on a
// declared root that is their ancestor, since a read from the ancestor
// reaches the protected subtree.
const normalizeLexical = (value: string): string => {
  const s = value.replaceAll("\\", "/").replace(/^\.\//, "")
  return s === "/" ? "/" : s.replace(/\/+$/, "")
}

const HOST_PLATFORM = resolveCrossOsEnv().platform

const tryRealpathWithTail = (
  candidate: string,
  platform: string,
  realpathOf?: (target: string) => string,
): string | undefined => {
  if (realpathOf === undefined && platform !== HOST_PLATFORM) return undefined
  const resolveReal = realpathOf ?? realpathSync
  const p = pathFor(platform)
  let cur = p.resolve(candidate)
  for (const tail: string[] = []; ;) {
    try {
      const resolved = resolveReal(cur)
      return normalizeLexical(tail.length === 0 ? resolved : p.join(resolved, ...tail))
    } catch {
      const parent = p.dirname(cur)
      if (parent === cur) return undefined
      tail.unshift(p.basename(cur))
      cur = parent
    }
  }
}

const decodeReferencePath = (raw: string, platform: string): string | undefined => {
  const trimmed = raw.trim()
  if (!/^file:/i.test(trimmed)) return raw
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "file:") return undefined
    const validated = validateFileUriToPath(parsed.href, platform)
    return validated.ok ? validated.value : undefined
  } catch { return undefined }
}

interface SensitiveAnchors { readonly dataRoots: readonly string[]; readonly exact: ReadonlySet<string>; readonly subtrees: readonly string[] }

const PROTECTED_HOME_EXACT_TAILS = [".netrc", ".git-credentials", ".npmrc", ".vault-token", ".pypirc", ".docker/config.json", ".kube/config", ".config/gh/hosts.yml", ".config/gcloud/credentials.db", ".config/gcloud/application_default_credentials.json", ".azure/accessTokens.json", ".azure/msal_token_cache.json"] as const
const XDG_EXACT_TAILS = ["gh/hosts.yml", "gcloud/credentials.db", "gcloud/application_default_credentials.json"] as const
const DATA_SUBTREE_TAILS = ["log", "tool-output", "shell", "snapshot", ...STEWARD_DATA_IDS] as const
const HOME_SUBTREE_TAILS = ["Library/Application Support/opencode", ...STEWARD_DATA_IDS.map(id => `Library/Application Support/${id}`), ".ssh", ".aws", ".gnupg", ".codex", ".config/codex"] as const
const XDG_SUBTREE_TAILS = ["codex"] as const

const sensitiveReferenceAnchors = (
  osEnv: CrossOsEnv,
  protectedAnchors: ProtectedAnchors,
  realpathOf?: (target: string) => string,
): SensitiveAnchors => {
  // Anchors fold through the host-match identity: win32 `Wildcard.match`
  // runs "si", so a differently-cased spelling of a protected store is the
  // same store to the host. POSIX keeps case-exact identity (MH-45).
  const dirs = resolveOsDirs(osEnv)
  const p = pathFor(osEnv.platform)
  const fold = (value: string): string => hostMatchIdentity(normalizeLexical(value), osEnv.platform)
  const dataRoots = new Set<string>(), exact = new Set<string>(), subtrees = new Set<string>()
  const homeSubtreeTails = [...HOME_SUBTREE_TAILS, ...GENERIC_PROTECTED_ANCHORS.homeTails, ...protectedAnchors.homeTails]
  const xdgSubtreeTails = [...XDG_SUBTREE_TAILS, ...GENERIC_PROTECTED_ANCHORS.xdgTails, ...protectedAnchors.xdgTails]
  const addForRoots = (d: string, c: string, h: string, xc: string): void => {
    dataRoots.add(d)
    const db = `${d}/opencode.db`
    exact.add(`${d}/auth.json`).add(db).add(`${db}-wal`).add(`${db}-shm`).add(`${db}-journal`)
    for (const tail of PROTECTED_HOME_EXACT_TAILS) exact.add(`${h}/${tail}`)
    for (const tail of XDG_EXACT_TAILS) exact.add(`${xc}/${tail}`)
    subtrees.add(c)
    for (const tail of DATA_SUBTREE_TAILS) subtrees.add(`${d}/${tail}`)
    for (const tail of homeSubtreeTails) subtrees.add(fold(`${h}/${tail}`))
    for (const tail of xdgSubtreeTails) subtrees.add(fold(`${xc}/${tail}`))
  }
  const data = fold(dirs.data), config = fold(dirs.config), home = fold(dirs.home), xdgConfig = fold(p.dirname(dirs.config))
  addForRoots(data, config, home, xdgConfig)
  const [realData, realConfig, realHome] = [dirs.data, dirs.config, dirs.home].map((d) => tryRealpathWithTail(d, osEnv.platform, realpathOf))
  if (realData !== undefined || realConfig !== undefined || realHome !== undefined) {
    const rd = fold(realData ?? data), rc = fold(realConfig ?? config), rh = fold(realHome ?? home), rxc = fold(p.dirname(realConfig ?? dirs.config))
    if (rd !== data || rc !== config || rh !== home || rxc !== xdgConfig) addForRoots(rd, rc, rh, rxc)
  }
  if (isWindowsPlatform(osEnv.platform)) {
    const addWinAppData = (rawRoot: string): void => {
      const resolved = tryRealpathWithTail(rawRoot, osEnv.platform, realpathOf)
      const candidates = resolved !== undefined && fold(resolved) !== fold(rawRoot)
        ? [fold(rawRoot), fold(resolved)]
        : [fold(rawRoot)]
      for (const appData of candidates) {
        const oc = `${appData}/opencode`
        dataRoots.add(oc)
        const db = `${oc}/opencode.db`
        exact.add(`${oc}/auth.json`).add(db).add(`${db}-wal`).add(`${db}-shm`).add(`${db}-journal`)
          .add(`${oc}/opencode.json`).add(`${oc}/opencode.jsonc`)
        for (const tail of DATA_SUBTREE_TAILS) subtrees.add(`${oc}/${tail}`)
        for (const id of STEWARD_DATA_IDS) subtrees.add(`${appData}/${id}`)
      }
    }
    const rawHomes = realHome !== undefined && fold(realHome) !== home ? [dirs.home, realHome] : [dirs.home]
    for (const h of rawHomes) {
      for (const tail of ["Roaming", "Local"]) addWinAppData(p.join(h, "AppData", tail))
    }
    for (const key of ["APPDATA", "LOCALAPPDATA"]) {
      const value = envVar(osEnv.env, key, osEnv.platform)
      if (value) addWinAppData(value)
    }
  }
  return { dataRoots: [...dataRoots], exact, subtrees: [...subtrees] }
}

const isAncestorOf = (path: string, anchor: string): boolean => anchor.startsWith(path === "/" ? "/" : `${path}/`)

const isProtectedReference = (path: string, anchors: SensitiveAnchors, platform: string): boolean => {
  const identity = hostMatchIdentity(path, platform)
  return anchors.dataRoots.some((root) => identity === root || isAncestorOf(identity, root)) ||
    anchors.exact.has(identity) ||
    anchors.subtrees.some((dir) => identity === dir || identity.startsWith(`${dir}/`) || isAncestorOf(identity, dir))
}

// Declared roots normalize to the same lexical the qualifier compares
// (`\\`→`/`, no `./` head, no trailing `/`); a root carrying `..` is itself
// an escape vector and contributes nothing. Rows without a resolved `path`
// (e.g. repository-typed references the host has not materialized) are
// skipped, not poisoned — the remaining roots stay usable facts.
const referenceResources = (
  rows: readonly unknown[],
  cwd: string,
  osEnv: CrossOsEnv,
  protectedAnchors: ProtectedAnchors,
  realpathOf?: (target: string) => string,
): string[] => {
  const anchors = sensitiveReferenceAnchors(osEnv, protectedAnchors, realpathOf)
  const p = pathFor(osEnv.platform)
  const root = normalizeLexical(cwd)
  const realRoot = tryRealpathWithTail(cwd, osEnv.platform, realpathOf) ?? root
  const resources: string[] = []
  for (const row of rows) {
    if (!isPlainRecord(row) || typeof row.path !== "string") continue
    const decoded = decodeReferencePath(row.path, osEnv.platform)
    if (decoded === undefined) continue
    const path = normalizeLexical(decoded)
    if (path === "" || path.split("/").includes("..")) continue
    const diskCandidate = isAbsolutePathToken(decoded, osEnv.platform) ? decoded : p.resolve(cwd, decoded)
    const realTarget = tryRealpathWithTail(diskCandidate, osEnv.platform, realpathOf)
    if (isProtectedReference(path, anchors, osEnv.platform) || (realTarget !== undefined && isProtectedReference(realTarget, anchors, osEnv.platform))) continue
    if (path === root && (realTarget === undefined || realTarget === realRoot)) { resources.push("."); continue }
    if (path.startsWith(`${root}/`)) {
      resources.push(...(realTarget === undefined || realTarget.startsWith(`${realRoot}/`) ? [path.slice(root.length + 1), path] : [realTarget]))
      continue
    }
    resources.push(path)
  }
  return resources
}

// The host surface the bridge catalog port consumes — five members read
// structurally so the real PluginContext satisfies it and a fixture
// boundary names exactly what it must declare (CS-TYPE-01 fixture truth:
// growth of the consumed surface fails typecheck at the fixture, never a
// cast). `agent`/`model`/`reference` stay optional members: a host that
// lacks the surface yields an ABSENT fact downstream.
export interface BridgeCatalogHost {
  readonly location: { readonly directory: string }
  readonly agent?: {
    list?(input?: unknown): Promise<{ readonly data?: readonly unknown[] } | undefined>
  }
  readonly model?: {
    list?(input?: unknown): Promise<{ readonly data?: readonly unknown[] } | undefined>
  }
  readonly reference?: {
    list?(input?: unknown): Promise<{ readonly data?: readonly unknown[] } | undefined>
  }
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<unknown>
  }
  readonly tool?: {
    /**
     * The live post-transform registry — `ctx.tool.list()` re-reads the
     * effective tools at call time, unlike a frozen transform-time probe
     * that can miss later replays (NBR-11). A resolved non-array value is
     * an absent fact, the same as a rejected read.
     */
    list?(): Promise<unknown>
  }
}

// The per-call bridge catalog fact read — the production port
// `setupDelegation` installs on every profile's driver. Each call re-reads
// the host's own surfaces (`agent.list`/`model.list` at the project
// location, `reference.list`, the native session row); a host surface that
// rejects or is absent yields an ABSENT fact — never an empty array that
// would masquerade as a complete catalog. Admission consumes it verbatim.
// `osEnv` injects the platform identity the sensitive-anchor filter and
// grant containment compare under; production keeps the real host env.
export const bridgeCatalogPort =
  (
    ctx: BridgeCatalogHost,
    osEnv: CrossOsEnv = resolveCrossOsEnv(),
    profiles = RUNTIME_PROFILES,
    realpathOf?: (target: string) => string,
    protectedAnchors: ProtectedAnchors = ALL_PROTECTED_ANCHORS,
  ) =>
    async (sessionID: string): Promise<BridgeCatalog> => {
      // The SESSION row names the project every scoped read runs under. The
      // plugin's own location is the install scope and may be a different
      // project, so it is never used as a fallback: without a session location
      // the lists cannot be scoped and every projected fact stays absent.
      const session = await ctx.session.get({ sessionID }).then((s) => s, () => undefined)
      const sessionRow = isPlainRecord(session) ? session : undefined
      const sessionDirectory = sessionRow !== undefined && isPlainRecord(sessionRow.location) &&
          typeof sessionRow.location.directory === "string" && sessionRow.location.directory !== ""
        ? sessionRow.location.directory
        : undefined
      const scope = sessionDirectory === undefined ? undefined : { location: { directory: sessionDirectory } }
      const readScoped = async (
        read: (() => Promise<{ readonly data?: readonly unknown[] } | undefined> | undefined) | undefined,
      ): Promise<readonly unknown[] | undefined> => {
        if (read === undefined) return undefined
        try {
          // A resolved response with no `data` member is an absent fact, not
          // an empty catalog: `[]` would mint a grant that omits valid targets.
          return (await read())?.data
        } catch {
          return undefined
        }
      }
      const [agents, models, references] = scope === undefined
        ? [undefined, undefined, undefined]
        : await Promise.all([
          readScoped(() => ctx.agent?.list?.(scope)),
          readScoped(() => ctx.model?.list?.(scope)),
          readScoped(() => ctx.reference?.list?.(scope)),
        ])
      const parentSessionRules = sessionRow === undefined
        ? undefined
        : sessionRow.permissions === undefined || sessionRow.permissions === null
          ? []
          : bridgePermissionRules(sessionRow.permissions)
      // NBR-11: the post-transform tool registry, re-read per call — a
      // transform-time probe froze a snapshot that predated the delegate
      // registrations' replay and lied about `subagent`. Without a session
      // row no ruleset resolves, so the surface stays absent by omission.
      const registry = sessionRow === undefined
        ? undefined
        : await ctx.tool?.list?.().then(
            (rows) => (Array.isArray(rows) ? rows : undefined),
            () => undefined,
          )
      return {
        profiles,
        platform: osEnv.platform,
        ...(agents === undefined
          ? {}
          : {
              agents: agents.flatMap((row) => {
                if (!isPlainRecord(row)) return []
                const id = typeof row.id === "string" ? row.id : typeof row.name === "string" ? row.name : undefined
                if (id === undefined) return []
                const rowModel = isPlainRecord(row.model) ? row.model : undefined
                const model = typeof rowModel?.providerID === "string" && typeof rowModel?.id === "string"
                  ? { providerID: rowModel.providerID, id: rowModel.id, ...(typeof rowModel.variant === "string" ? { variant: rowModel.variant } : {}) }
                  : undefined
                const permissions = bridgePermissionRules(row.permissions)
                return [{
                  id,
                  ...(typeof row.mode === "string" ? { mode: row.mode } : {}),
                  ...(row.hidden === true ? { hidden: true } : {}),
                  ...(model === undefined ? {} : { model }),
                  ...(permissions === undefined ? {} : { permissions }),
                }]
              }),
            }),
        ...(models === undefined
          ? {}
          : {
              models: models.flatMap((row) => {
                if (!isPlainRecord(row)) return []
                return typeof row.providerID === "string" && typeof row.id === "string"
                  ? [{ providerID: row.providerID, id: row.id, enabled: row.enabled !== false }]
                  : []
              }),
            }),
        ...bridgeToolSurface({ registry, agents, session: sessionRow }),
        ...(sessionDirectory === undefined || references === undefined
          ? {}
          : { references: referenceResources(references, sessionDirectory, osEnv, protectedAnchors, realpathOf) }),
        ...(parentSessionRules === undefined ? {} : { parentSessionRules }),
      }
    }

// The host's `Permission.Service.configured` fallback: a session agent with
// no resolved `agent.list` row means `missingAgentPermissions` — `*:* deny`
// — so every tool action is wholly disabled, never a permissive empty set.
const MISSING_AGENT_RULES: readonly BridgePermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
]

// The host's `selectable` gate (`Agent.Service`): only `mode !== "subagent"`
// and non-hidden agents can be the resolved default. `agent.list` returns the
// selected default first, so a non-selectable first row means `resolve`
// yields nothing at all — deny-all, not that row's permissions.
const selectableAgent = (row: unknown): Record<string, unknown> | undefined =>
  isPlainRecord(row) && row.mode !== "subagent" && row.hidden !== true ? row : undefined

// The names the bridge can ever emit. Scoping the projection to them keeps
// unrelated registrations — and their names — out of the catalog entirely.
const BRIDGE_DIRECT_TOOLS: ReadonlySet<string> = new Set(["subagent"])

// The host `Tool.snapshot` partition mirrored for bridge-routable names:
// `options.codemode === false` rows join the direct `tools` surface.
// Visibility is the verbatim `whollyDisabled` verdict:
// `findLast(Wildcard.match(action, rule.action))?.resource === "*" &&
// effect === "deny"` over `merge(agent?.permissions ?? missingAgentRules,
// session?.permissions ?? [])` — agent rows first, session rules last.
const bridgeToolSurface = (input: {
  readonly registry: readonly unknown[] | undefined
  readonly agents: readonly unknown[] | undefined
  readonly session: Record<string, unknown> | undefined
}): { readonly tools: BridgeToolRow[] } => {
  if (input.registry === undefined || input.session === undefined) return { tools: [] }
  // `agents.resolve(session.agent)`: a defined session agent resolves by
  // exact `id` map key only — a name-shaped or unknown value resolves
  // nothing. An absent agent resolves `selectedDefault()`, which the host's
  // `agent.list` contract returns first — but only when it is selectable
  // (`mode !== "subagent" && !hidden`); a non-selectable first row means no
  // selectable agent exists at all. Either miss is `missingAgentPermissions`
  // on the host — `*:* deny` — never the first row's rules.
  const sessionAgent = input.session.agent
  const agentRow = input.agents === undefined
    ? undefined
    : sessionAgent === undefined
      ? selectableAgent(input.agents[0])
      : typeof sessionAgent === "string"
        ? input.agents.find((row) => isPlainRecord(row) && row.id === sessionAgent)
        : undefined
  const agentRules = !isPlainRecord(agentRow)
    ? MISSING_AGENT_RULES
    : (bridgePermissionRules(agentRow.permissions) ?? MISSING_AGENT_RULES)
  const rules = [...agentRules, ...(bridgePermissionRules(input.session.permissions) ?? [])]
  const visible = (action: string): boolean => {
    const rule = rules.findLast((rule) => scopeWildcardMatch(action, rule.action))
    return rule === undefined || rule.resource !== "*" || rule.effect !== "deny"
  }
  const rows = input.registry.flatMap((row) => {
    if (!isPlainRecord(row) || typeof row.id !== "string") return []
    const options = isPlainRecord(row.options) ? row.options : undefined
    const action = typeof options?.permission === "string" ? options.permission : row.id
    return [{ name: row.id, direct: options?.codemode === false, visible: visible(action) }]
  })
  return {
    tools: rows
      .filter((row) => row.direct && row.visible && BRIDGE_DIRECT_TOOLS.has(row.name))
      .map((row): BridgeToolRow => ({ name: row.name, input: {} })),
  }
}
