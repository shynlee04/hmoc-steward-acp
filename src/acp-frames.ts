import { isWindowsPlatform, mergeExplicitHarnessEnv } from "./cross-os-platform.mjs"
import type { WireDialect, UpdateMeta } from "./wire-dialect-core"
import {
  asNumber,
  asRecord,
  asString,
  type AcpJson,
  type AcpJsonObject,
  type ForeignToolUpdate,
  type InitializeAuthMethod,
  type InitializeResult,
  type NewSessionResult,
  type ReadTextFileParams,
  type SessionMode,
  type SessionUpdate,
  type ToolBlock,
  type WriteTextFileParams,
} from "./acp-types"

// A session reply can be followed by updates before the driver owns the ID.
// The symbol survives the v1 observation spread, but never goes on the wire.
const attachment = Symbol("pending session catalog")
type PendingCatalog = { readonly [attachment]: () => readonly SessionUpdate[] }
const hasPendingCatalog = (result: object): result is PendingCatalog =>
  attachment in result && typeof result[attachment] === "function"
export const takeCatalogUpdates = (result: object): readonly SessionUpdate[] =>
  hasPendingCatalog(result) ? result[attachment]() : []

export class AttachmentFrames {
  private readonly pending = new Map<string, SessionUpdate[]>()

  begin(sessionId: string): PendingCatalog {
    const updates: SessionUpdate[] = []
    // Standalone clients can discard results. Evicted or superseded replies
    // cannot become authoritative later.
    if (this.pending.size >= 128 && !this.pending.has(sessionId)) {
      const oldest = this.pending.keys().next()
      if (!oldest.done) this.pending.delete(oldest.value)
    }
    this.pending.set(sessionId, updates)
    return {
      [attachment]: () => {
        if (this.pending.get(sessionId) !== updates) throw new Error("session catalog attachment expired")
        this.pending.delete(sessionId)
        return updates
      },
    }
  }

  observe(sessionId: string, update: SessionUpdate): void {
    const updates = this.pending.get(sessionId)
    if (updates === undefined) return
    if (updates.length >= 64) this.pending.delete(sessionId)
    else updates.push(update)
  }
}

// ── MH-25 final subprocess env boundary ─────────────────────────────────
// Secrets are scrubbed ONCE at the final subprocess boundary — the env
// actually handed to the spawned ACP child. The classifier is bounded to
// KNOWN secret surfaces: named keys, then known secret-name families; it
// is never an allowlist, so the spawned harness's own vendor contract env,
// required OS-inherited env and unknown non-secret workspace vars all pass
// through verbatim. The launch path never opens `.env` or any
// credential/native store and never infers an ambient variable's origin
// from its value — exclusion is by key name only. Every engine spawn in
// the plugin funnels through this same boundary call — the scrub itself
// is never duplicated.
//
// Accepted name-bound limitations (documented, never silent):
// credential-FILE pointers (`KUBECONFIG`, `AWS_SHARED_CREDENTIALS_FILE`,
// `PGPASSFILE`, `NETRC`) stay — they are operational paths the vendor's
// own tooling may need, the ticket bars value-origin inference, and the
// files' contents are never read on this path. Public-identifier
// `*_API_KEY` values (publishable/firebase-style keys) drop with the
// convention family: the child is a foreign vendor binary whose contract
// env is its own namespaces, so least privilege errs toward
// non-disclosure.

// Exact drops — every form of these named non-vendor secret surfaces,
// checked BEFORE the vendor preserve-prefix so `DEVIN_CLOUD` (owner
// decision D2: never inspected, consumed, forwarded or given Cloud-API
// meaning), bare canonical names no `_`-prefixed family pattern can see
// (`API_KEY`, `PGPASSWORD`, `SQLCMDPASSWORD`) and inline cloud
// service-account keys inside a vendor prefix still die at the boundary.
const SPAWN_ENV_EXCLUDED_KEYS: ReadonlySet<string> = new Set([
  // D2: the Devin Cloud-API surface is dropped by name, never given
  // semantics.
  "DEVIN_CLOUD",
  // Standard registry token carriers.
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  // Host/git provider credentials.
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  // Bare canonical secret names — a `_NAME` family pattern cannot see the
  // un-prefixed forms; `PGPASSWORD`/`SQLCMDPASSWORD` carry no underscore
  // before PASSWORD.
  "API_KEY",
  "PGPASSWORD",
  "SQLCMDPASSWORD",
  // License keys the `*_KEY` material families do not name.
  "NEW_RELIC_LICENSE_KEY",
  // Cloud service-account material — inline account keys die even inside
  // a vendor preserve namespace; the vendor keeps only its
  // credential-FILE path vars (`GOOGLE_APPLICATION_CREDENTIALS`).
  "AWS_SECRET_ACCESS_KEY",
  "AWS_ACCESS_KEY_ID",
  "GCP_SERVICE_KEY",
  "GCLOUD_SERVICE_KEY",
  "GOOGLE_SERVICE_KEY",
  "GOOGLE_SA_KEY",
  "AZURE_CLIENT_CERTIFICATE_PATH",
  // `.env`/dotenvx carriers — the loader-key surface, excluded even when
  // set ambiently; the file itself is never opened on this path.
  "DOTENV_KEY",
  // Serialized auth/native-store material handed over env. Dropping the
  // ssh-agent/GPG-agent vars disables in-child agent-based auth — a
  // deliberate isolation trade-off carried into phase-2 `devin -p`
  // children (git clone / signed-commit work re-authenticates there).
  "DOCKER_AUTH_CONFIG",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GPG_AGENT_INFO",
])

// Vendor launch/auth contract namespaces, PER SPAWNED HARNESS — the
// preserve set is the spawned dialect's declared `envPreserve` plus the
// plugin's shared `ND_*` bridge env, so a `devin` child never sees
// Google/AGY credential env (`GEMINI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`,
// `GCP_*` tokens) and an `agy` child never sees `DEVIN_*` credential env
// (`DEVIN_TOKEN`): vendor-managed auth reuse keeps only the vendor's own
// contract namespaces. A dialect that declares no `envPreserve` keeps
// `ND_*` only. Runs AFTER the exact-drop list, so `DEVIN_CLOUD` and the
// inline `*_SERVICE_KEY` material still die.
const SPAWN_ENV_PRESERVE_SHARED = /^ND_/i

// Known secret-name families — bounded suffix/prefix patterns over names
// that are secrets by convention: token/secret/credential carriers,
// password carriers (`*_PASS`, `*_PASSWORD`, `*_PASSWD`, `*_PASSPHRASE`,
// `*_PWD` — bare `PWD` is the cwd var and deliberately passes),
// `*_SECRET_KEY` and Rails `*_SECRET_KEY_BASE`, key-material `*_KEY`
// classes, `*_AUTH` blobs, `*_PAT` personal-access tokens, `*_API_KEY`
// (generic on purpose — a workspace `*_API_KEY` is far more often a secret
// than a public identifier, the named list it replaced kept missing
// canonical surfaces, and the preserve check runs FIRST so the spawned
// harness's own contract keys survive), `*_WEBHOOK_URL` bearer URLs,
// Kafka `*_JAAS_CONFIG`, npm config-injected credential carriers, and
// DSN/database/service-URL connection strings.
const SPAWN_ENV_EXCLUDED_FAMILIES: readonly RegExp[] = [
  /^NPM_CONFIG_/i,
  /_TOKEN$/i,
  /_SECRET$/i,
  /_CREDENTIALS?$/i,
  /(?:^|_)SECRET_KEY$/i,
  /(?:^|_)SECRET_KEY_BASE$/i,
  /(?:^|_)(?:PASS|PASSWORD|PASSWD|PASSPHRASE)$/i,
  /_PWD$/i,
  /(?:^|_)(?:PRIVATE|SIGNING|ENCRYPTION|SESSION|SSH|STORAGE|ADMIN|MASTER|SERVICE_ROLE)_KEY$/i,
  /_API_KEY$/i,
  /_AUTH$/i,
  /_PAT$/i,
  /_WEBHOOK_URL$/i,
  /_JAAS_CONFIG$/i,
  /(?:^|_)(?:DATABASE(?:_[A-Z0-9]+)*_(?:URL|URI)|DB(?:_[A-Z0-9]+)*_(?:URL|URI)|(?:POSTGRES(?:QL)?|MYSQL|MARIADB|MONGO(?:DB)?|REDIS(?:_TLS)?|CLICKHOUSE|INFLUX(?:DB)?|NEO4J|SQLITE|AMQP|RABBITMQ|KAFKA|NATS|PULSAR|JDBC|ODBC|LDAP|MLFLOW_TRACKING)_(?:URL|URI)|CONNECTION_STRING|DSN)$/i,
]

const isPublishingKeyName = (key: string): boolean =>
  /_DEPLOY_KEY$/i.test(key) || /^NPM_.*_KEY$/i.test(key)

const isSecretFamily = (key: string): boolean =>
  SPAWN_ENV_EXCLUDED_FAMILIES.some((family) => family.test(key))

// Isolated accounts cannot inherit secrets via vendor namespace exceptions.
export const stripIsolatedAccountEnv = (
  env: Readonly<Record<string, string>>,
  accountEnvVars: readonly string[],
  platform: string,
): Record<string, string> => {
  const windows = isWindowsPlatform(platform)
  const accountKeys = new Set(windows ? accountEnvVars.map((key) => key.toUpperCase()) : accountEnvVars)
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const upper = key.toUpperCase()
    return !accountKeys.has(windows ? upper : key) &&
      !SPAWN_ENV_EXCLUDED_KEYS.has(upper) && !isPublishingKeyName(key) && !isSecretFamily(key)
  }))
}

const LOADER_ENV_KEYS: ReadonlySet<string> = new Set([
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "BASH_ENV",
  "ENV",
  "GLIBC_TUNABLES",
  "GCONV_PATH",
  "HOSTALIASES",
  "ZDOTDIR",
  "CDPATH",
  "IFS",
])

const isLoaderInjectionKey = (upper: string): boolean =>
  LOADER_ENV_KEYS.has(upper) || upper.startsWith("LD_") || upper.startsWith("DYLD_") || upper.startsWith("PYTHON")

export const stripLoaderEnv = (env: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(([key]) => !isLoaderInjectionKey(key.toUpperCase())),
  )

// The final subprocess env boundary: drop known secret surfaces by key
// name, preserve everything else verbatim — OS-inherited env, unknown
// workspace vars and the spawned dialect's own vendor namespaces
// (`dialect` is always the caller's bound dialect — never a silent
// vendor default; an unrecognized dialect keeps only the shared `ND_*`
// bridge env). Normalize away `undefined` entries — the same scrubbed map
// is the env handed to the spawned child, used for executable resolution,
// and the only env diagnostics may ever quote.
const DIALECT_PRESERVABLE_EXCLUDED_KEYS: ReadonlySet<string> = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
])

export const scrubSpawnEnv = (env: NodeJS.ProcessEnv, dialect: WireDialect): Record<string, string> => {
  const preserve = dialect.envPreserve
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => {
        if (entry[1] === undefined) return false
        const upper = entry[0].toUpperCase()
        if (isLoaderInjectionKey(upper) || isPublishingKeyName(entry[0])) return false
        const preservedByDialect = preserve?.test(entry[0]) === true
        if (SPAWN_ENV_EXCLUDED_KEYS.has(upper) && !(preservedByDialect && DIALECT_PRESERVABLE_EXCLUDED_KEYS.has(upper))) {
          return false
        }
        return (
          SPAWN_ENV_PRESERVE_SHARED.test(entry[0]) ||
          preservedByDialect ||
          !isSecretFamily(entry[0])
        )
      },
    ),
  )
}

const explicitSpawnEnvs = new WeakMap<object, Readonly<Record<string, string>>>()

const definedEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))

// Binds explicitly configured per-harness / shared-global env vars to a launch
// env object so Acp.spawn preserves them while scrubbing ambient process.env.
export const bindExplicitSpawnEnv = (env: Record<string, string>, explicitEnv: Readonly<Record<string, string>>): Record<string, string> => {
  const allowed = definedEnv(mergeExplicitHarnessEnv({}, explicitEnv))
  if (Object.keys(allowed).length > 0) explicitSpawnEnvs.set(env, allowed)
  return env
}

export const explicitSpawnEnvFor = (env: object): Readonly<Record<string, string>> | undefined => explicitSpawnEnvs.get(env)

// Spawn env composition: scrub the ambient base first, then merge
// allowed operator-bound explicit vars.
// Merging before scrubbing would silently delete explicitly configured
// secret env vars whose names match secret families.
export const composeSpawnEnv = (
  baseEnv: NodeJS.ProcessEnv,
  explicitEnv: Readonly<Record<string, string>> | undefined,
  dialect: WireDialect,
  platform?: string,
): Record<string, string> => {
  const scrubbed = scrubSpawnEnv(baseEnv, dialect)
  return explicitEnv === undefined ? scrubbed : definedEnv(mergeExplicitHarnessEnv(scrubbed, explicitEnv, platform))
}

const STDERR_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-ant-[A-Za-z0-9_-]{14,}|sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[bpoas]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]+)\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /(https?:\/\/)([^/\s:@]+:[^/\s@]+@)/gi,
]
const STDERR_KV_SECRET_RE =
  /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|session[_-]?token|password|passwd|secret|token|authorization)\b\s*[:=]\s*["']?)([^\s"',;}{]{6,})(["']?)/gi

export const scrubStderrTail = (text: string): string => {
  let out = STDERR_CREDENTIAL_PATTERNS.reduce(
    (acc, re, i) => (i === 4 ? acc.replace(re, "$1[REDACTED]@") : acc.replace(re, "[REDACTED]")),
    text,
  )
  out = out.replace(STDERR_KV_SECRET_RE, "$1[REDACTED]$3")
  return out
}


const validByteSize = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined

const MAX_AUDIO_MIME_TYPE_CHARS = 80
const decodeAudioMimeType = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim()
  if (cleaned === "") return undefined
  return cleaned.slice(0, MAX_AUDIO_MIME_TYPE_CHARS)
}

const BASE64_COMPACT_RE = /^[A-Za-z0-9+/_-]+={0,2}$/

const base64DecodedByteLength = (raw: string): number | undefined => {
  const compact = raw.replace(/\s+/g, "")
  if (compact.length === 0 || compact.length % 4 === 1 || !BASE64_COMPACT_RE.test(compact)) {
    return undefined
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0
  if (padding > 0 && compact.length % 4 !== 0) return undefined
  return Math.floor((compact.length * 3) / 4) - padding
}

const decodeContentBlock = (candidate: Readonly<Record<string, unknown>>): ToolBlock | undefined => {
  if (candidate.type === "text" && typeof candidate.text === "string") {
    return { type: "text", text: candidate.text }
  }
  if (candidate.type === "resource") {
    const embedded = asRecord(candidate.resource)
    const src = embedded ?? candidate
    const uri = nonBlankString(src.uri)
    const name = nonBlankString(src.name) ?? nonBlankString(candidate.name) ?? nonBlankString(src.title)
    const mimeType = nonBlankString(src.mimeType)
    const description = nonBlankString(src.description) ?? nonBlankString(candidate.description)
    const text = asString(src.text)
    const blob = asString(src.blob)
    const sizeBytes =
      validByteSize(src.size) ??
      validByteSize(candidate.size) ??
      (blob !== undefined ? base64DecodedByteLength(blob) : undefined)
    if (
      uri === undefined &&
      name === undefined &&
      description === undefined &&
      text === undefined &&
      sizeBytes === undefined
    ) {
      return undefined
    }
    return {
      type: "resource",
      ...(uri === undefined ? {} : { uri }),
      ...(name === undefined ? {} : { name }),
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(description === undefined ? {} : { description }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(text === undefined ? {} : { text }),
    }
  }
  if (candidate.type === "resource_link") {
    const uri = nonBlankString(candidate.uri)
    const name = nonBlankString(candidate.name) ?? nonBlankString(candidate.title)
    const mimeType = nonBlankString(candidate.mimeType)
    const description = nonBlankString(candidate.description)
    const sizeBytes = validByteSize(candidate.size)
    if (uri === undefined && name === undefined && description === undefined && sizeBytes === undefined) {
      return undefined
    }
    return {
      type: "resource",
      ...(uri === undefined ? {} : { uri }),
      ...(name === undefined ? {} : { name }),
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(description === undefined ? {} : { description }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
    }
  }
  if (candidate.type === "image") {
    const mimeType = nonBlankString(candidate.mimeType)
    const uri = nonBlankString(candidate.uri)
    const data = asString(candidate.data)
    const dataBytes = data !== undefined && data.length > 0 ? data.length : undefined
    if (mimeType === undefined && uri === undefined && dataBytes === undefined) return undefined
    return {
      type: "image",
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(uri === undefined ? {} : { uri }),
      ...(dataBytes === undefined ? {} : { dataBytes }),
    }
  }
  if (candidate.type === "audio") {
    const mimeType = decodeAudioMimeType(candidate.mimeType)
    const data = asString(candidate.data)
    const dataBytes =
      data !== undefined ? (base64DecodedByteLength(data) ?? (data.length > 0 ? data.length : undefined)) : undefined
    if (mimeType === undefined && dataBytes === undefined) return undefined
    return {
      type: "audio",
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(dataBytes === undefined ? {} : { dataBytes }),
    }
  }
  return undefined
}

export const toolBlocks = (update: unknown): readonly ToolBlock[] => {
  const content = asRecord(update)?.content
  if (!Array.isArray(content)) return []
  const blocks: ToolBlock[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (!block) continue
    if (block.type === "diff") {
      const path = asString(block.path)
      const newText = asString(block.newText)
      if (path !== undefined && newText !== undefined) {
        blocks.push({ type: "diff", path, newText, oldText: block.oldText === null ? null : asString(block.oldText) })
      }
      continue
    }
    if (block.type === "terminal") {
      const terminalId = nonBlankString(block.terminalId)
      if (terminalId !== undefined) blocks.push({ type: "terminal", terminalId })
      continue
    }
    if (block.type === "content") {
      const inner = asRecord(block.content)
      if (inner !== undefined) {
        const decoded = decodeContentBlock(inner)
        if (decoded !== undefined) blocks.push(decoded)
      }
      continue
    }
    const decoded = decodeContentBlock(block)
    if (decoded !== undefined) blocks.push(decoded)
  }
  return blocks
}


export const acpJsonRecord = (value: unknown): AcpJsonObject | undefined => {
  const parsed = parseAcpJson(value)
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined
}

// A JSON-RPC result-shaped frame must be a plain object; null, arrays, and
// scalars are peer contract violations that callers must see by name.
export const requireAcpJsonRecord = (value: unknown, label: string): AcpJsonObject => {
  const record = acpJsonRecord(value)
  if (record === undefined) throw new Error(`${label} returned invalid non-object result`)
  return record
}

export const isReservedAcpProperty = (key: string): boolean =>
  key === "__proto__" || key === "constructor" || key === "prototype"

// `_meta` is the one standard vendor-extension point: stripping it
// recursively inside `agentCapabilities` removes payloads at every known
// subtree boundary (promptCapabilities._meta, loadSession-adjacent blocks,
// ...) without touching unknown standard fields. Key paths and value
// shapes are collected so a caller can still name the extensions.
const stripVendorMetaObject = (
  value: AcpJsonObject,
  path: string,
  found: { key: string; shape: "record" | "array" | "scalar" }[],
): AcpJsonObject => {
  const out: AcpJsonObject = {}
  for (const [key, entry] of Object.entries(value)) {
    if (isReservedAcpProperty(key)) continue
    if (key === "_meta") {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        for (const [metaKey, metaValue] of Object.entries(entry)) {
          found.push({
            key: `${path}._meta.${metaKey}`,
            shape: metaValue !== null && typeof metaValue === "object" ? (Array.isArray(metaValue) ? "array" : "record") : "scalar",
          })
        }
      }
      continue
    }
    out[key] = stripVendorMeta(entry, `${path}.${key}`, found)
  }
  return out
}

const stripVendorMeta = (
  value: AcpJson,
  path: string,
  found: { key: string; shape: "record" | "array" | "scalar" }[],
): AcpJson => {
  if (Array.isArray(value)) return value.map((entry) => stripVendorMeta(entry, path, found))
  if (value !== null && typeof value === "object") {
    return stripVendorMetaObject(value, path, found)
  }
  return value
}

export const parseInitializeResult = (raw: unknown): InitializeResult | undefined => {
  const record = asRecord(raw)
  if (record === undefined) return undefined
  const agentInfo = asRecord(record.agentInfo)
  const rawCapabilities = acpJsonRecord(record.agentCapabilities)
  const capabilitiesMeta: { key: string; shape: "record" | "array" | "scalar" }[] = []
  const agentCapabilities =
    rawCapabilities === undefined ? undefined : stripVendorMetaObject(rawCapabilities, "agentCapabilities", capabilitiesMeta)
  const meta = acpJsonRecord(record._meta)
  const authMethods = Array.isArray(record.authMethods)
    ? record.authMethods.flatMap((entry): InitializeAuthMethod[] => {
      const method = asRecord(entry)
      if (method === undefined) return []
      const id = asString(method.id)
      const name = asString(method.name)
      const description = asString(method.description)
      return id === undefined ? [] : [{
        id,
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
      }]
    })
    : undefined
  return {
    ...(typeof record.protocolVersion === "number" && Number.isFinite(record.protocolVersion)
      ? { protocolVersion: record.protocolVersion }
      : {}),
    ...(agentInfo === undefined
      ? {}
      : {
        agentInfo: {
          ...(asString(agentInfo.name) === undefined ? {} : { name: asString(agentInfo.name)! }),
          ...(asString(agentInfo.title) === undefined ? {} : { title: asString(agentInfo.title)! }),
          ...(asString(agentInfo.version) === undefined ? {} : { version: asString(agentInfo.version)! }),
        },
      }),
    ...(agentCapabilities === undefined ? {} : { agentCapabilities }),
    ...(capabilitiesMeta.length === 0 ? {} : { capabilitiesMeta }),
    ...(authMethods === undefined ? {} : { authMethods }),
    ...(meta === undefined ? {} : { meta }),
  }
}

// Unlike a JSON cast, this also checks injected engines and malformed nested fields.
export const parseAcpJson = (value: unknown): AcpJson | undefined => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const result: AcpJson[] = []
    for (const item of value) {
      const parsed = parseAcpJson(item)
      if (parsed === undefined) return undefined
      result.push(parsed)
    }
    return result
  }
  const record = asRecord(value)
  if (!record || Object.getPrototypeOf(value) !== Object.prototype) return undefined
  const result: AcpJsonObject = {}
  for (const [key, item] of Object.entries(record)) {
    const parsed = parseAcpJson(item)
    if (parsed === undefined) return undefined
    Object.defineProperty(result, key, { value: parsed, enumerable: true, writable: true, configurable: true })
  }
  return result
}


const nonBlankString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined

// `meta` is the dialect-parsed read of `update._meta`, delivered with the
// update event — this function only shapes standard tool fields plus those
// typed facts; it never reads vendor keys itself.
const serializeToolBlock = (block: ToolBlock): AcpJsonObject => {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text }
    case "diff":
      return { type: "diff", path: block.path, newText: block.newText, ...(block.oldText === undefined ? {} : { oldText: block.oldText }) }
    case "resource":
      return {
        type: "resource",
        ...(block.uri === undefined ? {} : { uri: block.uri }),
        ...(block.name === undefined ? {} : { name: block.name }),
        ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }),
        ...(block.description === undefined ? {} : { description: block.description }),
        ...(block.sizeBytes === undefined ? {} : { sizeBytes: block.sizeBytes }),
        ...(block.text === undefined ? {} : { text: block.text }),
      }
    case "image":
      return {
        type: "image",
        ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }),
        ...(block.uri === undefined ? {} : { uri: block.uri }),
        ...(block.dataBytes === undefined ? {} : { dataBytes: block.dataBytes }),
      }
    case "audio":
      return {
        type: "audio",
        ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }),
        ...(block.dataBytes === undefined ? {} : { dataBytes: block.dataBytes }),
      }
    case "terminal":
      return { type: "terminal", terminalId: block.terminalId }
  }
}

export const foreignToolUpdate = (value: unknown, meta: UpdateMeta = {}): ForeignToolUpdate | undefined => {
  const update = asRecord(value)
  if (!update || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) return undefined
  const toolCallId = asString(update.toolCallId)
  if (!toolCallId) return undefined
  const data: AcpJsonObject = {}
  for (const key of ["title", "status", "kind"] as const) {
    const parsed = asString(update[key])
    if (parsed !== undefined) data[key] = parsed
  }
  for (const key of ["rawInput", "rawOutput"] as const) {
    const parsed = parseAcpJson(update[key])
    if (parsed !== undefined) data[key] = parsed
  }
  if (Array.isArray(update.locations)) {
    data.locations = update.locations.flatMap((location): AcpJsonObject[] => {
      const entry = asRecord(location)
      const path = asString(entry?.path)
      if (path === undefined) return []
      const line = asNumber(entry?.line)
      return [{ path, ...(line === undefined ? {} : { line }) }]
    })
  }
  const blocks = toolBlocks(update)
  if (blocks.length || (Array.isArray(update.content) && update.content.length === 0)) {
    data.blocks = blocks.map(serializeToolBlock)
  }
  for (const key of ["cwd", "timeoutMs", "canceled", "commandNames", "subagentParent"] as const) {
    const parsed = parseAcpJson(meta[key])
    if (parsed !== undefined) data[key] = parsed
  }
  if (meta.terminalExit !== undefined) {
    const { terminalId, exitCode, signal } = meta.terminalExit
    data.terminalExit = {
      ...(terminalId === undefined ? {} : { terminalId }),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(signal === undefined ? {} : { signal }),
    }
  }
  const raw = parseAcpJson(value)
  if (raw !== undefined) data.raw = raw
  const name = nonBlankString(update.name) ?? nonBlankString(meta.toolName)
  return { event: update.sessionUpdate === "tool_call" ? "call" : "update", toolCallId, name, status: asString(update.status), data }
}

export const parseSessionModes = (rawModes: unknown): NewSessionResult["modes"] => {
  const modesRec = asRecord(rawModes)
  if (!modesRec) return undefined
  const currentModeId = asString(modesRec.currentModeId)
  const availableModes = Array.isArray(modesRec.availableModes)
    ? modesRec.availableModes.flatMap((item): SessionMode[] => {
      const entry = asRecord(item)
      const id = asString(entry?.id)
      if (!id) return []
      const name = asString(entry?.name)
      return [{ id, ...(name !== undefined ? { name } : {}) }]
    })
    : undefined
  if (currentModeId === undefined && availableModes === undefined) return undefined
  return {
    ...(currentModeId !== undefined ? { currentModeId } : {}),
    ...(availableModes !== undefined ? { availableModes } : {}),
  }
}

const MAX_ACP_UINT32 = 0xffffffff

function isAcpAbsolutePath(value: string): boolean {
  if (value.trim() === "" || value.includes("\0")) return false
  return value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value)
}

function parseOptionalUint32(
  value: unknown,
  field: string,
): { readonly ok: true; readonly value?: number | null } | { readonly ok: false; readonly detail: string } {
  if (value === undefined) return { ok: true }
  if (value === null) return { ok: true, value: null }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_ACP_UINT32) {
    return { ok: true, value }
  }
  return { ok: false, detail: `${field} must be a non-negative uint32 integer or null` }
}

export function parseReadTextFileParams(
  raw: unknown,
): { readonly ok: true; readonly params: ReadTextFileParams } | { readonly ok: false; readonly detail: string } {
  if (Array.isArray(raw)) return { ok: false, detail: "params must be an object" }
  const record = asRecord(raw)
  if (record === undefined) return { ok: false, detail: "params must be an object" }
  const sessionId = asString(record.sessionId)
  if (sessionId === undefined || sessionId.trim() === "") {
    return { ok: false, detail: "sessionId must be a non-empty string" }
  }
  const path = asString(record.path)
  if (path === undefined || !isAcpAbsolutePath(path)) {
    return { ok: false, detail: "path must be an absolute path string" }
  }
  const line = parseOptionalUint32(record.line, "line")
  if (!line.ok) return line
  const limit = parseOptionalUint32(record.limit, "limit")
  if (!limit.ok) return limit
  return {
    ok: true,
    params: {
      sessionId,
      path,
      ...(line.value !== undefined ? { line: line.value } : {}),
      ...(limit.value !== undefined ? { limit: limit.value } : {}),
    },
  }
}

export function parseWriteTextFileParams(
  raw: unknown,
): { readonly ok: true; readonly params: WriteTextFileParams } | { readonly ok: false; readonly detail: string } {
  if (Array.isArray(raw)) return { ok: false, detail: "params must be an object" }
  const record = asRecord(raw)
  if (record === undefined) return { ok: false, detail: "params must be an object" }
  const sessionId = asString(record.sessionId)
  if (sessionId === undefined || sessionId.trim() === "") {
    return { ok: false, detail: "sessionId must be a non-empty string" }
  }
  const path = asString(record.path)
  if (path === undefined || !isAcpAbsolutePath(path)) {
    return { ok: false, detail: "path must be an absolute path string" }
  }
  if (typeof record.content !== "string") {
    return { ok: false, detail: "content must be a string" }
  }
  return {
    ok: true,
    params: {
      sessionId,
      path,
      content: record.content,
    },
  }
}

export function extractCallbackError(error: unknown, fallbackMessage: string): {
  readonly code: number
  readonly message: string
  readonly data?: unknown
} {
  const record = asRecord(error)
  const rawCode = record?.code
  const code =
    typeof rawCode === "number" && Number.isInteger(rawCode) && rawCode >= -0x80000000 && rawCode <= 0x7fffffff
      ? rawCode
      : -32603
  const message =
    error instanceof Error && error.message.trim() !== ""
      ? error.message
      : typeof record?.message === "string" && record.message.trim() !== ""
        ? record.message
        : fallbackMessage
  return {
    code,
    message,
    ...(record?.data !== undefined ? { data: record.data } : {}),
  }
}

