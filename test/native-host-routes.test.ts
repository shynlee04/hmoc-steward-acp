import { describe, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, join, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type {
  JobInfo,
  ModelInfo,
  ModelRef,
  PermissionRule,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessagesResponse,
} from "@opencode/client"
import { resolveCrossOsEnv, resolveHome } from "../src/cross-os-platform"
import {
  AGY_1_4_3_CATALOG,
  AGY_1_4_3_MODEL_THINKING,
  hostRouteCases,
} from "./support/host-route-fixtures"

const DRIVE = process.env.MH73_HOST_DRIVE === "1"
const OPENCODE = process.env.MH73_OPENCODE ?? join(resolveHome(resolveCrossOsEnv()), ".opencode/bin/opencode")
const DEFAULT_HOST_VERSION = "2.4.5"
const DEFAULT_HOST_SHA256 = "946d56e33f6887931a8b4a77169084ac9efe8da5865d3f4f5b71cfb9f38d726d"
const hostVersion = process.env.MH73_HOST_VERSION ?? DEFAULT_HOST_VERSION
const expectedHostSHA = process.env.MH73_HOST_SHA256 ?? DEFAULT_HOST_SHA256
type HostContractId = "background" | "foreground"
const hostContractId: HostContractId = (() => {
  const selected = process.env.MH73_HOST_CONTRACT ?? "background"
  if (selected !== "background" && selected !== "foreground") {
    throw new Error(`MH73_HOST_CONTRACT must be background or foreground, saw ${selected}`)
  }
  return selected
})()
const PROVIDER = "antigravity"
const HISTORICAL_PROVIDER = "antigravity-native"
const LOOPBACK = "mh73-loopback"
const HYDROGEN = { providerID: PROVIDER, id: "gemini-4-hydrogen" } as const
const HYDROGEN_XHIGH: ModelRef = { ...HYDROGEN, variant: "xhigh" }
const LOOPBACK_MODEL: ModelRef = { providerID: LOOPBACK, id: "mh73-scripted" }
const REQUEST_TIMEOUT_MS = 20_000
const WAIT_TIMEOUT_MS = 45_000
const HOST_STOP_TIMEOUT_MS = 5_000
const TEST_TIMEOUT_MS = 300_000
const RUN_DIR_PREFIX = "mh73-host-routes-"

type Client = ReturnType<typeof OpenCode.make>
type SubagentJob = Extract<JobInfo, { kind: "subagent" }>
type SyntheticMessage = Extract<SessionMessageInfo, { type: "synthetic" }>

interface SnapshotInfo {
  readonly digest: string
  readonly path: string
  readonly createdUtc: string
  readonly sourceHead: string
  readonly sourceDirty: boolean | null
}

interface WireFrame {
  readonly line: number
  readonly direction?: string
  readonly msg?: {
    readonly method?: string
    readonly params?: unknown
  }
}

interface FacetReceipt {
  readonly requested: string
  readonly applied?: string
  readonly appliedState: "confirmed" | "applied-unconfirmed" | "misconfirmed"
  readonly resolvedEffort?: string
}

interface SelectionReceipt {
  readonly line: number
  readonly sessionID: string
  readonly agent: string
  readonly kind: "primary" | "compaction" | "title" | "generate" | "unknown"
  readonly origin: "explicit-model" | "named-agent-model" | "unknown"
  readonly requested: string | null
  readonly resolved: string
  readonly confirmed: {
    readonly model: FacetReceipt | null
    readonly effort: FacetReceipt | null
  }
}

interface SelectionSummary {
  readonly journalLine: number
  readonly origin: SelectionReceipt["origin"]
  readonly requested: string | null
  readonly resolved: string
  readonly confirmed: SelectionReceipt["confirmed"]
}

interface RouteResult {
  readonly path: string
  readonly driveOrigin: string
  readonly sessionID: string
  readonly parentID: string | null
  readonly agent: string | null
  readonly requested: { readonly source: string; readonly ref: string }
  readonly resolved: string
  readonly permissionsInherited: boolean | null
  readonly ownership: HostChildOwnership | null
  readonly notices: number
  readonly markerReturned: boolean
  readonly observedToolParts: readonly string[]
  readonly selection: SelectionSummary | null
  readonly foreignPrompts: number
  readonly foreignConfigWrites: readonly string[]
  readonly compactionForeignPrompts?: number
}

interface ChildRouteSpec {
  readonly path: string
  readonly driveOrigin: string
  readonly parentModel: ModelRef
  readonly drive: { readonly kind: "prompt"; readonly text: string } | { readonly kind: "command"; readonly name: string }
  readonly description: string
  readonly childMarker: string
  readonly expectedChildAgent: string
  readonly requested: { readonly source: string; readonly ref: string }
  readonly builtin?: { readonly explicitModel?: string }
  readonly wakeMarker: string
}

type DeliverableShape = "command" | "subagent-tool"
type TerminalCarrierKind = "background-notice" | "completed-subagent-tool" | "synthetic-subagent-message"

type HostChildOwnership =
  | {
      readonly kind: "job"
      readonly status: string
      readonly sessionID: string
      readonly childSessionID: string
      readonly agent: string
    }
  | {
      readonly kind: "session"
      readonly status: "parented"
      // The host row's own execution marker, recorded as observed; the
      // ownership witness is durable parentage, never a transient active
      // map that a completed child can legitimately leave.
      readonly activity: "running" | "idle"
      readonly sessionID: string
      readonly childSessionID: string
      readonly agent: string
    }

interface TerminalCarrier {
  readonly kind: TerminalCarrierKind
  readonly text: string
}

interface HostDelivery {
  readonly carrier: TerminalCarrier
  readonly rows: SessionMessagesResponse
}

interface DrivenChildRoute {
  readonly spec: ChildRouteSpec
  readonly parentID: string
  readonly childID: string
}

interface TerminalCensusRow {
  readonly path: string
  readonly parentID: string
  readonly childID: string
  readonly carrier: TerminalCarrierKind
  readonly carriers: readonly TerminalCarrierKind[]
}

interface HostContract {
  readonly id: HostContractId
  carrierFor(shape: DeliverableShape): TerminalCarrierKind
  drive(input: {
    readonly label: string
    readonly parentID: string
    readonly description: string
    readonly expectedAgent: string
    readonly start: () => Promise<unknown>
  }): Promise<HostChildOwnership>
  assertChildTool(input: {
    readonly label: string
    readonly childID: string
    readonly part: SessionMessageAssistantTool
  }): void
  awaitDelivery(input: {
    readonly label: string
    readonly parentID: string
    readonly childMarker: string
    readonly wakeMarker: string
    readonly shape: DeliverableShape
  }): Promise<HostDelivery>
}

const deliverableShape = (spec: ChildRouteSpec): DeliverableShape =>
  spec.builtin === undefined ? "command" : "subagent-tool"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const snippet = (value: string): string => {
  const compact = value.replace(/\s+/g, " ").trim()
  return compact.length <= 160 ? compact : `${compact.slice(0, 157)}...`
}

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

const sameJson = (left: unknown, right: unknown): boolean => canonical(left) === canonical(right)

const refText = (model: ModelRef | undefined): string => {
  if (model === undefined) return "unset"
  return model.variant === undefined || model.variant === "default"
    ? `${model.providerID}/${model.id}`
    : `${model.providerID}/${model.id}#${model.variant}`
}

interface FixtureModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

const fixtureModelText = (model: FixtureModelRef): string =>
  model.variant === undefined || model.variant === "default"
    ? `${model.providerID}/${model.id}`
    : `${model.providerID}/${model.id}#${model.variant}`

const relativeRef = (path: string, ref: string): string => {
  const prefix = `${PROVIDER}/`
  if (!ref.startsWith(prefix)) throw new Error(`${path}: selection ref ${ref} is not scoped to ${PROVIDER}`)
  return ref.slice(prefix.length)
}

const fieldString = (row: Record<string, unknown>, key: string, context: string): string => {
  const value = row[key]
  if (typeof value !== "string" || value === "") throw new Error(`${context}: expected a non-empty string at "${key}"`)
  return value
}

const optionalString = (row: Record<string, unknown>, key: string, context: string): string | undefined => {
  const value = row[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || value === "") throw new Error(`${context}: expected a non-empty string at "${key}"`)
  return value
}

interface NdjsonRow {
  readonly line: number
  readonly value: Record<string, unknown>
}

const readNdjson = (path: string, label: string): NdjsonRow[] => {
  if (!existsSync(path)) return []
  const rows: NdjsonRow[] = []
  const lines = readFileSync(path, "utf8").split("\n")
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue
    const lineNumber = index + 1
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${label}:${lineNumber}: malformed JSON (${detail}): ${snippet(line)}`)
    }
    if (!isRecord(parsed)) throw new Error(`${label}:${lineNumber}: expected a JSON object: ${snippet(line)}`)
    rows.push({ line: lineNumber, value: parsed })
  }
  return rows
}

const assistantMessages = (rows: SessionMessagesResponse): SessionMessageAssistant[] =>
  rows.data.filter((message): message is SessionMessageAssistant => message.type === "assistant")

const assistantText = (rows: SessionMessagesResponse): string =>
  assistantMessages(rows)
    .flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []))
    .join("\n")

const toolParts = (rows: SessionMessagesResponse): SessionMessageAssistantTool[] =>
  assistantMessages(rows).flatMap((message) =>
    message.content.filter((part): part is SessionMessageAssistantTool => part.type === "tool"),
  )

const completedSubagentPart = (rows: SessionMessagesResponse): SessionMessageAssistantTool | undefined =>
  toolParts(rows).find((part) => part.name === "subagent" && part.state.status === "completed")

const toolContentText = (part: SessionMessageAssistantTool): string => {
  if (part.state.status !== "completed") throw new Error(`tool part ${part.id} is not completed`)
  return part.state.content.flatMap((content) => content.type === "text" ? [content.text] : []).join("\n")
}

const syntheticNotices = (rows: SessionMessagesResponse): SyntheticMessage[] =>
  rows.data.filter((message): message is SyntheticMessage =>
    message.type === "synthetic" && message.text.includes('<background-result kind="subagent"'))

const findSubagentJob = (jobs: readonly JobInfo[], description: string): SubagentJob | undefined =>
  jobs.find((job): job is SubagentJob => job.kind === "subagent" && job.description === description)

const BACKGROUND_RESULT_MARKUP = '<background-result kind="subagent"'
const SUBAGENT_MARKUP = "<subagent "

const terminalCarriers = (rows: SessionMessagesResponse, childMarker: string): TerminalCarrier[] => {
  const synthetic = rows.data.filter((message): message is SyntheticMessage => message.type === "synthetic")
  const notices: TerminalCarrier[] = synthetic
    .filter((message) => message.text.includes(BACKGROUND_RESULT_MARKUP) && message.text.includes(childMarker))
    .map((message) => ({ kind: "background-notice", text: message.text }))
  const tools: TerminalCarrier[] = toolParts(rows)
    .filter((part) => part.name === "subagent" && part.state.status === "completed")
    .flatMap((part): TerminalCarrier[] => {
      const text = toolContentText(part)
      return text.includes(SUBAGENT_MARKUP) && text.includes('state="completed"') && text.includes(childMarker)
        ? [{ kind: "completed-subagent-tool", text }]
        : []
    })
  const delivered: TerminalCarrier[] = synthetic
    .filter((message) =>
      message.text.includes(SUBAGENT_MARKUP) &&
      message.text.includes('state="completed"') &&
      message.text.includes(childMarker))
    .map((message) => ({ kind: "synthetic-subagent-message", text: message.text }))
  return [...notices, ...tools, ...delivered]
}

const asWireFrame = (record: Record<string, unknown>, line: number): WireFrame => {
  const context = `wire:${line}`
  const direction = record["direction"]
  if (direction !== undefined && typeof direction !== "string") {
    throw new Error(`${context}: direction must be a string: ${snippet(JSON.stringify(record))}`)
  }
  const rawMsg = record["msg"]
  if (rawMsg === undefined) return { line, ...(direction === undefined ? {} : { direction }) }
  if (!isRecord(rawMsg)) throw new Error(`${context}: msg must be an object: ${snippet(JSON.stringify(record))}`)
  const rawMethod = rawMsg["method"]
  if (rawMethod !== undefined && typeof rawMethod !== "string") {
    throw new Error(`${context}: msg.method must be a string: ${snippet(JSON.stringify(rawMsg))}`)
  }
  return {
    line,
    ...(direction === undefined ? {} : { direction }),
    msg: {
      ...(rawMethod === undefined ? {} : { method: rawMethod }),
      params: rawMsg["params"],
    },
  }
}

const readWire = (path: string): WireFrame[] =>
  readNdjson(path, "wire").map(({ line, value }) => asWireFrame(value, line))

const wireMethod = (frame: WireFrame): string | undefined => frame.msg?.method

const wireParams = (frame: WireFrame): Record<string, unknown> | undefined =>
  isRecord(frame.msg?.params) ? frame.msg.params : undefined

const wireSessionId = (frame: WireFrame): string | undefined => {
  const params = wireParams(frame)
  return params !== undefined && typeof params.sessionId === "string" ? params.sessionId : undefined
}

const wirePromptText = (frame: WireFrame): string => {
  const params = wireParams(frame)
  if (params === undefined || !Array.isArray(params.prompt)) return ""
  return params.prompt
    .flatMap((block) => isRecord(block) && typeof block.text === "string" ? [block.text] : [])
    .join("\n")
}

const DELIVERY = /<native-delivery>\n([\s\S]*?)\n<\/native-delivery>/

const deliveryRows = (text: string, context: string): Record<string, unknown>[] => {
  const match = DELIVERY.exec(text)
  if (match === null) return []
  const raw = match[1] ?? ""
  let payload: unknown
  try {
    payload = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${context}: malformed native-delivery JSON (${detail}): ${snippet(raw)}`)
  }
  if (!isRecord(payload)) throw new Error(`${context}: native-delivery payload must be an object: ${snippet(raw)}`)
  const rows: unknown[] = []
  for (const key of ["transcript", "pending"]) {
    const value = payload[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) throw new Error(`${context}: native-delivery "${key}" must be an array: ${snippet(raw)}`)
    rows.push(...value)
  }
  return rows.map((row, index) => {
    if (!isRecord(row)) throw new Error(`${context}: native-delivery row ${index} must be an object: ${snippet(raw)}`)
    return row
  })
}

const isChildTurnPrompt = (frame: WireFrame, marker: string): boolean => {
  if (wireMethod(frame) !== "session/prompt") return false
  return deliveryRows(wirePromptText(frame), `wire:${frame.line}`).some((row) =>
    row["kind"] === "user" &&
    typeof row["text"] === "string" &&
    row["text"].startsWith("You are a subagent spawned by another session.") &&
    row["text"].includes(marker))
}

const isTurnPrompt = (frame: WireFrame, marker: string): boolean => {
  if (wireMethod(frame) !== "session/prompt") return false
  return deliveryRows(wirePromptText(frame), `wire:${frame.line}`).some((row) =>
    row["kind"] === "user" && typeof row["text"] === "string" && row["text"].includes(marker))
}

const promptsForSession = (frames: readonly WireFrame[], sessionID: string): WireFrame[] =>
  frames.filter((frame) => wireMethod(frame) === "session/prompt" && wireSessionId(frame) === sessionID)

const configWritesForSession = (frames: readonly WireFrame[], sessionID: string): WireFrame[] =>
  frames.filter((frame) => wireMethod(frame) === "session/set_config_option" && wireSessionId(frame) === sessionID)

const configWriteValue = (writes: readonly string[], configId: string, path: string): string => {
  const matches = writes.filter((write) => write.startsWith(`${configId}=`))
  if (matches.length !== 1) {
    throw new Error(`${path}: expected one ${configId} confirmation, saw ${JSON.stringify(matches)}`)
  }
  const match = matches[0]
  if (match === undefined) throw new Error(`${path}: ${configId} confirmation disappeared`)
  return match.slice(configId.length + 1)
}

const decodeFacetReceipt = (value: unknown, context: string): FacetReceipt | null => {
  if (value === null) return null
  if (!isRecord(value)) throw new Error(`${context}: facet receipt must be an object or null`)
  const requested = fieldString(value, "requested", context)
  const applied = optionalString(value, "applied", context)
  const appliedState = fieldString(value, "appliedState", context)
  if (appliedState !== "confirmed" && appliedState !== "applied-unconfirmed" && appliedState !== "misconfirmed") {
    throw new Error(`${context}: unknown appliedState ${appliedState}`)
  }
  const resolvedEffort = optionalString(value, "resolvedEffort", context)
  return {
    requested,
    ...(applied === undefined ? {} : { applied }),
    appliedState,
    ...(resolvedEffort === undefined ? {} : { resolvedEffort }),
  }
}

const decodeSelection = (value: Record<string, unknown>, line: number): SelectionReceipt => {
  const context = `selection journal:${line}`
  if (value["version"] !== 1) throw new Error(`${context}: unsupported selection receipt version ${String(value["version"])}`)
  if (value["provider"] !== PROVIDER) throw new Error(`${context}: provider ${String(value["provider"])} is not ${PROVIDER}`)
  const sessionID = fieldString(value, "sessionID", context)
  const agent = fieldString(value, "agent", context)
  const kind = fieldString(value, "kind", context)
  if (kind !== "primary" && kind !== "compaction" && kind !== "title" && kind !== "generate" && kind !== "unknown") {
    throw new Error(`${context}: unknown request kind ${kind}`)
  }
  const origin = fieldString(value, "origin", context)
  if (origin !== "explicit-model" && origin !== "named-agent-model" && origin !== "unknown") {
    throw new Error(`${context}: unknown selection origin ${origin}`)
  }
  const resolved = fieldString(value, "resolved", context)
  const requestedValue = value["requested"]
  if (requestedValue !== null && (typeof requestedValue !== "string" || requestedValue === "")) {
    throw new Error(`${context}: requested must be a non-empty string or null`)
  }
  const confirmedValue = value["confirmed"]
  if (!isRecord(confirmedValue)) throw new Error(`${context}: confirmed must be an object`)
  if (!Object.hasOwn(confirmedValue, "model") || !Object.hasOwn(confirmedValue, "effort")) {
    throw new Error(`${context}: confirmed must carry model and effort receipts`)
  }
  return {
    line,
    sessionID,
    agent,
    kind,
    origin,
    requested: requestedValue,
    resolved,
    confirmed: {
      model: decodeFacetReceipt(confirmedValue["model"], `${context} confirmed.model`),
      effort: decodeFacetReceipt(confirmedValue["effort"], `${context} confirmed.effort`),
    },
  }
}

const readSelectionReceipts = (path: string): SelectionReceipt[] =>
  readNdjson(path, "selection journal").flatMap(({ line, value }) => {
    const type = value["t"]
    if (type === "selection") return [decodeSelection(value, line)]
    if (type === "bridge") return []
    if (type === undefined && typeof value["event"] === "string") return []
    throw new Error(`selection journal:${line}: unknown journal entry type ${JSON.stringify(type)}`)
  })

const readManifest = (directory: string): SnapshotInfo | undefined => {
  const manifestPath = join(directory, "MANIFEST.json")
  if (!existsSync(manifestPath)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const digest = typeof parsed["digest"] === "string" ? parsed["digest"] : undefined
  const createdUtc = typeof parsed["createdUtc"] === "string" ? parsed["createdUtc"] : ""
  const sourceHead = typeof parsed["sourceHead"] === "string" ? parsed["sourceHead"] : "unknown"
  if (digest === undefined || digest !== basename(directory)) return undefined
  return { digest, path: directory, createdUtc, sourceHead, sourceDirty: parsed["sourceDirty"] === true }
}

const resolveSnapshot = (repo: string): SnapshotInfo => {
  const configured = process.env.MH73_SNAPSHOT
  if (configured !== undefined && configured !== "") {
    const manifest = readManifest(resolve(configured))
    if (manifest === undefined) throw new Error(`MH73_SNAPSHOT is not a verified local-build snapshot: ${configured}`)
    return manifest
  }
  const root = join(repo, ".local-builds")
  if (!existsSync(root)) throw new Error(`no .local-builds at ${root}; run node scripts/local-build.mjs build first`)
  const rows = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
    .flatMap((entry) => {
      const manifest = readManifest(join(root, entry.name))
      return manifest === undefined ? [] : [manifest]
    })
  rows.sort((left, right) => right.createdUtc.localeCompare(left.createdUtc))
  const selected = rows[0]
  if (selected === undefined) throw new Error(`no verified snapshot under ${root}; run node scripts/local-build.mjs build`)
  return selected
}

const HEX64 = /^[0-9a-f]{64}$/
const REVISION = /^[0-9a-f]{40}$/
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

interface PackageIdentity {
  readonly name: string
  readonly version: string
}

const packageIdentity = (path: string): PackageIdentity | undefined => {
  if (!existsSync(path)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const name = parsed["name"]
  const version = parsed["version"]
  if (typeof name !== "string" || name === "" || typeof version !== "string" || version === "") return undefined
  return { name, version }
}

// UTF-8 byte order matches the runner's `line.encode("utf-8")` ordering;
// JavaScript's UTF-16 code-unit comparison diverges on supplementary
// characters.
const compareUtf8 = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"))

// The deterministic payload manifest from the packed-matrix driver: sorted
// `path\tkind\t...` rows over the extracted package, root node_modules and
// .bun excluded, SHA-256 of the newline-terminated row stream.
const payloadManifestDigest = (root: string): string => {
  const rows: string[] = []
  const walk = (directory: string, prefix: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => compareUtf8(left.name, right.name))
    for (const entry of entries) {
      const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`
      if (prefix === "" && (entry.name === "node_modules" || entry.name === ".bun")) continue
      if (relativePath.includes("\t") || relativePath.includes("\n") || relativePath.includes("\r")) {
        throw new Error(`payload path contains a manifest separator: ${JSON.stringify(relativePath)}`)
      }
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(absolute, relativePath)
        continue
      }
      if (entry.isFile()) {
        const bytes = readFileSync(absolute)
        const mode = (lstatSync(absolute).mode & 0o777).toString(8)
        rows.push(`${relativePath}\tfile\t${mode}\t${bytes.length}\t${createHash("sha256").update(bytes).digest("hex")}`)
        continue
      }
      if (entry.isSymbolicLink()) {
        const target = readlinkSync(absolute)
        if (target.includes("\t") || target.includes("\n") || target.includes("\r")) {
          throw new Error(`payload symlink target contains a manifest separator: ${JSON.stringify(relativePath)}`)
        }
        rows.push(`${relativePath}\tsymlink\t${target}`)
        continue
      }
      throw new Error(`payload entry ${relativePath} is not a regular file, directory or symlink`)
    }
  }
  walk(root, "")
  rows.sort(compareUtf8)
  return createHash("sha256").update(rows.length === 0 ? "" : `${rows.join("\n")}\n`).digest("hex")
}

const COMPAT_ENV_KEYS = [
  "COMPAT_PACKED_TARBALL",
  "COMPAT_PACKED_PATH",
  "COMPAT_PACKED_SHA256",
  "COMPAT_CANDIDATE_REVISION",
  "COMPAT_CANDIDATE_CREATED_UTC",
  "COMPAT_PAYLOAD_DIGEST",
] as const

const requiredCompatEnv = (key: (typeof COMPAT_ENV_KEYS)[number]): string => {
  const value = process.env[key]
  if (value === undefined || value === "") throw new Error(`${key} is required for a packed candidate`)
  return value
}

// The committed packed-artifact identity seam: a driver-provided tarball,
// extracted payload, revision and creation time are verified against the
// bytes and the extracted package before the payload path is registered.
const resolvePackedCandidate = (repo: string): SnapshotInfo | undefined => {
  const provided = COMPAT_ENV_KEYS.filter((key) => {
    const value = process.env[key]
    return value !== undefined && value !== ""
  })
  if (provided.length === 0) return undefined
  const missing = COMPAT_ENV_KEYS.filter((key) => {
    const value = process.env[key]
    return value === undefined || value === ""
  })
  if (missing.length > 0) throw new Error(`packed candidate identity is incomplete: missing ${missing.join(", ")}`)

  const tarball = resolve(requiredCompatEnv("COMPAT_PACKED_TARBALL"))
  const payload = resolve(requiredCompatEnv("COMPAT_PACKED_PATH"))
  const expectedSha = requiredCompatEnv("COMPAT_PACKED_SHA256")
  const revision = requiredCompatEnv("COMPAT_CANDIDATE_REVISION")
  const createdUtc = requiredCompatEnv("COMPAT_CANDIDATE_CREATED_UTC")
  const expectedDigest = requiredCompatEnv("COMPAT_PAYLOAD_DIGEST")
  if (!HEX64.test(expectedSha)) throw new Error(`COMPAT_PACKED_SHA256 is not a SHA-256 hex digest: ${expectedSha}`)
  if (!HEX64.test(expectedDigest)) throw new Error(`COMPAT_PAYLOAD_DIGEST is not a SHA-256 hex digest: ${expectedDigest}`)
  if (!REVISION.test(revision)) throw new Error(`COMPAT_CANDIDATE_REVISION is not a Git revision: ${revision}`)
  if (!ISO_INSTANT.test(createdUtc) || !Number.isFinite(Date.parse(createdUtc))) {
    throw new Error(`COMPAT_CANDIDATE_CREATED_UTC is not an ISO instant: ${createdUtc}`)
  }
  if (Date.parse(createdUtc) > Date.now() + 86_400_000) throw new Error("candidate creation time is in the future")

  if (!existsSync(tarball) || !lstatSync(tarball).isFile()) throw new Error(`packed tarball is missing: ${tarball}`)
  const actualSha = createHash("sha256").update(readFileSync(tarball)).digest("hex")
  if (actualSha !== expectedSha) throw new Error(`packed tarball digest ${actualSha} != ${expectedSha}`)
  if (!existsSync(payload) || !lstatSync(payload).isDirectory()) throw new Error(`extracted payload is missing: ${payload}`)

  const sourceIdentity = packageIdentity(join(repo, "package.json"))
  const payloadIdentity = packageIdentity(join(payload, "package.json"))
  if (sourceIdentity === undefined) throw new Error(`source package.json is unreadable at ${repo}`)
  if (payloadIdentity === undefined) throw new Error(`extracted payload carries no readable package.json at ${payload}`)
  if (payloadIdentity.name !== sourceIdentity.name || payloadIdentity.version !== sourceIdentity.version) {
    throw new Error(
      `payload package ${payloadIdentity.name}@${payloadIdentity.version} != source ${sourceIdentity.name}@${sourceIdentity.version}`,
    )
  }

  const digest = payloadManifestDigest(payload)
  if (digest !== expectedDigest) throw new Error(`payload manifest digest ${digest} != ${expectedDigest}`)

  let sourceDirty: boolean | null = null
  if (existsSync(join(repo, ".git"))) {
    const gitField = (args: readonly string[]): string => {
      try {
        return execFileSync("git", ["-C", repo, ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim()
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`packed candidate Git verification failed (${args.join(" ")}): ${detail}`)
      }
    }
    const head = gitField(["rev-parse", "HEAD"])
    if (head !== revision) throw new Error(`candidate revision ${revision} != checked-out HEAD ${head}`)
    const committedAt = gitField(["show", "-s", "--format=%cI", revision])
    if (committedAt !== createdUtc) throw new Error(`candidate creation time ${createdUtc} != commit time ${committedAt}`)
    sourceDirty = gitField(["status", "--porcelain"]) !== ""
  }

  return { digest, path: payload, createdUtc, sourceHead: revision, sourceDirty }
}

const resolveCandidate = (repo: string): SnapshotInfo => resolvePackedCandidate(repo) ?? resolveSnapshot(repo)

const packageVersion = (repo: string, name: string): string => {
  const path = join(repo, "node_modules", name, "package.json")
  if (!existsSync(path)) return "missing"
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return isRecord(parsed) && typeof parsed["version"] === "string" ? parsed["version"] : "unknown"
  } catch {
    return "unreadable"
  }
}

const ownsRunDir = (candidate: string): boolean => {
  const root = resolve(tmpdir())
  const resolved = resolve(candidate)
  return resolved.startsWith(`${root}${sep}`) && basename(resolved).startsWith(RUN_DIR_PREFIX)
}

const loopbackProviderSource = String.raw`
import { appendFileSync } from "node:fs"

const LOG = process.env.MH73_LOOPBACK_LOG
const log = (entry) => {
  if (LOG !== undefined && LOG !== "") appendFileSync(LOG, JSON.stringify(entry) + "\n")
}

const textOf = (prompt) => prompt.map((message) =>
  typeof message.content === "string"
    ? message.content
    : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
).join("\n")

const usage = () => ({
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
})

const finish = (reason) => ({ type: "finish", usage: usage(), finishReason: { unified: reason, raw: reason } })

const streamOf = (parts) => new ReadableStream({
  start(controller) {
    for (const part of parts) controller.enqueue(part)
    controller.close()
  },
})

const textParts = (text) => [
  { type: "stream-start", warnings: [] },
  { type: "text-start", id: "text-mh73" },
  { type: "text-delta", id: "text-mh73", delta: text },
  { type: "text-end", id: "text-mh73" },
  finish("stop"),
]

const routeFor = (text) => {
  if (text.includes("MH73-BUILTIN-EXPLICIT")) {
    return { id: "explicit", description: "MH73 builtin explicit", prompt: "MH73-CHILD-EXPLICIT", model: "antigravity/gemini-4-hydrogen#xhigh" }
  }
  if (text.includes("MH73-BUILTIN-NAMED")) {
    return { id: "named", description: "MH73 builtin named", prompt: "MH73-CHILD-NAMED" }
  }
  if (text.includes("MH73-BUILTIN-LEGACY")) {
    return { id: "legacy", description: "MH73 builtin legacy", prompt: "MH73-CHILD-LEGACY", model: "antigravity-native/gemini-4-hydrogen#xhigh" }
  }
  return undefined
}

const decide = (options) => {
  const text = textOf(options.prompt)
  const tools = (options.tools ?? []).map((tool) => tool.name)
  const hasToolResult = options.prompt.some((message) => message.role === "tool")
  log({ tools, hasToolResult, backgroundResult: text.includes('<background-result kind="subagent"'), text: text.slice(0, 200) })
  if (text.includes('<background-result kind="subagent"')) return textParts("MH73-WAKE-ACK")
  if (hasToolResult) return textParts("MH73-LOOPBACK-CONTINUED")
  const selected = routeFor(text)
  if (selected !== undefined && tools.includes("subagent")) {
    const input = JSON.stringify({
      agent: "mh73-role",
      description: selected.description,
      prompt: selected.prompt,
      ...(selected.model === undefined ? {} : { model: selected.model }),
    })
    const id = "call-mh73-" + selected.id
    return [
      { type: "stream-start", warnings: [] },
      { type: "tool-input-start", id, toolName: "subagent" },
      { type: "tool-input-delta", id, delta: input },
      { type: "tool-input-end", id },
      { type: "tool-call", toolCallId: id, toolName: "subagent", input },
      finish("tool-calls"),
    ]
  }
  return textParts("MH73-LOOPBACK-OTHER")
}

export function createMh73LoopbackProvider(options) {
  const provider = options !== null && typeof options === "object" && typeof options.name === "string" ? options.name : "mh73-loopback"
  return {
    specificationVersion: "v3",
    languageModel(modelID) {
      return {
        specificationVersion: "v3",
        provider,
        modelId: modelID,
        supportedUrls: {},
        doStream: async (input) => ({ stream: streamOf(decide(input)) }),
        doGenerate: async () => ({
          content: [{ type: "text", text: "MH73-LOOPBACK-GENERATE" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: usage(),
          warnings: [],
        }),
      }
    },
  }
}
`

const fakeAcpWrapper = (bun: string, fakeAcp: string): string =>
  `#!/bin/sh\nexec "${bun}" "${fakeAcp}" "$@"\n`

const freePort = async (): Promise<number> => {
  const listener = createServer()
  await new Promise<void>((onListen) => listener.listen(0, "127.0.0.1", () => onListen()))
  const address = listener.address()
  await new Promise<void>((onClose) => listener.close(() => onClose()))
  if (address === null || typeof address === "string") throw new Error("failed to allocate a loopback port")
  return address.port
}

const stopHost = async (host: ReturnType<typeof Bun.spawn>): Promise<void> => {
  if (host.exitCode === null) {
    host.kill("SIGTERM")
    const deadline = Date.now() + HOST_STOP_TIMEOUT_MS
    while (host.exitCode === null && Date.now() < deadline) await Bun.sleep(50)
    if (host.exitCode === null) host.kill("SIGKILL")
  }
  await host.exited
}

describe.skipIf(!DRIVE)(`MH-73 installed OpenCode ${hostVersion} native host routes`, () => {
  test(
    "drives native root, builtin subagent, named agent, and command routes with real selection receipts",
    async () => {
      const repo = resolve(import.meta.dirname, "..")
      let runDir: string | undefined
      let host: ReturnType<typeof Bun.spawn> | undefined
      let client: Client | undefined
      const requireClient = (): Client => {
        if (client === undefined) throw new Error("host client is not connected")
        return client
      }
      let wirePath: string | undefined
      let loopbackPath: string | undefined
      let selectionPath: string | undefined
      const printDiagnostics = (): void => {
        const paths: ReadonlyArray<readonly [string, string | undefined]> = [
          ["wire", wirePath],
          ["loopback", loopbackPath],
          ["selection", selectionPath],
        ]
        for (const [label, path] of paths) {
          if (path === undefined || !existsSync(path)) continue
          const lines = readFileSync(path, "utf8").trim().split("\n")
          console.error(`MH73 ${label} tail:\n${lines.slice(-25).join("\n")}`)
        }
        if (runDir !== undefined) {
          const stderrPath = join(runDir, "host.stderr")
          if (existsSync(stderrPath)) {
            const lines = readFileSync(stderrPath, "utf8").trim().split("\n")
            console.error("MH73 host.stderr tail:\n" + lines.slice(-25).join("\n"))
          }
        }
      }
      try {
        const snapshot = resolveCandidate(repo)
        const bun = process.execPath
        const fakeAcp = join(repo, "test/fake-acp.ts")
        if (!existsSync(OPENCODE)) throw new Error(`installed OpenCode is missing: ${OPENCODE}`)
        const cliHash = createHash("sha256").update(readFileSync(OPENCODE)).digest("hex")
        if (cliHash !== expectedHostSHA) {
          throw new Error(`installed OpenCode digest ${cliHash} does not match the selected host artifact at ${OPENCODE}`)
        }
        if (!existsSync(fakeAcp)) throw new Error(`fake ACP peer is missing: ${fakeAcp}`)

        const createdRunDir = mkdtempSync(join(tmpdir(), RUN_DIR_PREFIX))
        runDir = createdRunDir
        const directory = join(createdRunDir, "workspace")
        const home = join(createdRunDir, "home")
        const wire = join(createdRunDir, "wire.ndjson")
        const hostStderr = join(createdRunDir, "host.stderr")
        const loopbackLog = join(createdRunDir, "loopback.ndjson")
        const selectionLog = join(createdRunDir, "selection.ndjson")
        const loopbackModule = join(createdRunDir, "loopback-provider.mjs")
        const fakeConfigPath = join(createdRunDir, "fake-options.json")
        const wrapper = join(createdRunDir, "fake-acp")
        wirePath = wire
        loopbackPath = loopbackLog
        selectionPath = selectionLog
        for (const folder of [directory, home]) mkdirSync(folder, { recursive: true })
        execFileSync("git", ["init", "-q", directory])
        writeFileSync(wrapper, fakeAcpWrapper(bun, fakeAcp), { mode: 0o700 })
        writeFileSync(fakeConfigPath, JSON.stringify(AGY_1_4_3_CATALOG))
        writeFileSync(loopbackModule, loopbackProviderSource)

        const parentPermissions: PermissionRule[] = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "src/**", effect: "allow" },
        ]
        const agentModel = refText(HYDROGEN_XHIGH)
        const commandModel = `${PROVIDER}/gemini-4-hydrogen#xhigh`
        const config = {
          experimental: { subagent_depth: 2 },
          plugins: [
            { package: snapshot.path, options: { harnesses: { antigravity: { bin: wrapper } } } },
          ],
          providers: {
            [LOOPBACK]: {
              name: "MH73 Loopback",
              package: `aisdk:${pathToFileURL(loopbackModule).href}`,
              models: {
                "mh73-scripted": {
                  modelID: "mh73-scripted",
                  name: "MH73 Scripted",
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  limit: { context: 200_000, output: 8_192 },
                },
              },
            },
          },
          agents: {
            "mh73-role": { mode: "all", model: agentModel, description: "MH73 builtin role" },
            "mh73-driver": { mode: "all", description: "MH73 loopback driver" },
          },
          commands: {
            "mh73-command-model": {
              template: "MH73-COMMAND-MODEL-MARKER",
              description: "MH73 command model",
              subagent: true,
              model: commandModel,
            },
            "mh73-command-inherited": {
              template: "MH73-COMMAND-INHERITED-MARKER",
              description: "MH73 command inherited",
              subagent: true,
            },
          },
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        }

         const location = { directory }
        const env: Record<string, string> = {
          HOME: home,
          PATH: process.env.PATH ?? "",
          TMPDIR: createdRunDir,
          XDG_CONFIG_HOME: join(createdRunDir, "xdg-config"),
          XDG_DATA_HOME: join(createdRunDir, "xdg-data"),
          XDG_STATE_HOME: join(createdRunDir, "xdg-state"),
          XDG_CACHE_HOME: join(createdRunDir, "xdg-cache"),
          OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
          OPENCODE_DISABLE_MODELS_FETCH: "true",
          OPENCODE_DISABLE_AUTOUPDATE: "true",
          FAKE_ACP_DIALECT: "antigravity",
           FAKE_ACP_SCENARIO: "recovery",
           FAKE_ACP_CONFIG: fakeConfigPath,
           FAKE_ACP_LOG: wire,
           FAKE_ACP_TRANSCRIPT: join(createdRunDir, "foreign-sessions.json"),
           FAKE_ACP_STAGE_MS: "120",
          FAKE_ACP_NATIVE_POLICY: "1",
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          AGY_ACP_BIN: wrapper,
          MH73_LOOPBACK_LOG: loopbackLog,
          ND_BRIDGE_LOG: selectionLog,
        }
        const sleep = (ms: number): Promise<void> => Bun.sleep(ms)
        const request = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
        const waitFor = async <T>(
          label: string,
          read: () => Promise<T>,
          accept: (value: T) => boolean,
          timeoutMs = WAIT_TIMEOUT_MS,
        ): Promise<T> => {
          const deadline = Date.now() + timeoutMs
          let last: T | undefined
          let lastError = ""
          while (Date.now() < deadline && host?.exitCode === null) {
            try {
              last = await read()
              if (accept(last)) return last
            } catch (error) {
              lastError = error instanceof Error ? error.stack ?? error.message : String(error)
            }
            await sleep(120)
          }
          const observed = last === undefined ? lastError : JSON.stringify(last).slice(0, 1800)
          throw new Error(`${label}: ${observed}; host exit ${host?.exitCode ?? "running"}`)
        }
        const messageRows = async (sessionID: string): Promise<SessionMessagesResponse> =>
          requireClient().message.list({ sessionID }, request())
        const modelList = async (): Promise<ModelInfo[]> =>
          (await requireClient().model.list({ location }, request())).data
        const modelsText = (models: readonly ModelInfo[]): string[] =>
          models
            .filter((model) => model.providerID === PROVIDER)
            .map((model) => `${model.id}#${model.variants.map((variant) => variant.id).join(",")}`)
        const hydrogenRow = (models: readonly ModelInfo[]): ModelInfo | undefined =>
          models.find((model) => model.providerID === HYDROGEN.providerID && model.id === HYDROGEN.id)
        const createSession = async (input: {
          readonly agent: string
          readonly model: ModelRef
          readonly title: string
          readonly permissions?: readonly PermissionRule[]
        }): Promise<SessionInfo> =>
          requireClient().session.create(
            { location, agent: input.agent, model: input.model, title: input.title, permissions: input.permissions },
            request(),
          )
        const promptTurn = async (sessionID: string, text: string, marker: string): Promise<SessionMessagesResponse> => {
          await requireClient().session.prompt({ sessionID, text }, request())
          return waitFor(`reply ${marker}`, () => messageRows(sessionID), (rows) => assistantText(rows).includes(marker))
        }
        const lastAssistantModel = (rows: SessionMessagesResponse): ModelRef | undefined =>
          assistantMessages(rows).at(-1)?.model
        const assertPermissions = (
          path: string,
          label: string,
          observed: readonly PermissionRule[] | undefined,
          expected: readonly PermissionRule[],
        ): void => {
          if (!sameJson(observed, expected)) {
            throw new Error(`${path}: ${label} permissions ${JSON.stringify(observed)} != configured ${JSON.stringify(expected)}`)
          }
        }
        const routeRows: RouteResult[] = []
        const trackedSessions: string[] = []
        const availableTools = new Set<string>()
        let explicitChild: SessionInfo | undefined
        let explicitChildMarker = ""
        let explicitForeignPromptCount = 0
        let compactionForeignPromptCount: number | undefined

        const authFile = join(createdRunDir, "xdg-config/opencode/service.json")
        const startHost = async () => {
          const port = await freePort()
          const url = `http://127.0.0.1:${port}`
          const spawned = Bun.spawn(
            [OPENCODE, "serve", "--service", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"],
            {
              cwd: directory,
              env,
              stdout: Bun.file(join(createdRunDir, "host.stdout")),
              stderr: Bun.file(hostStderr),
            },
          )
          host = spawned
          return waitFor(
            `owned service ${hostVersion}`,
            async () => {
              const parsed: unknown = JSON.parse(readFileSync(authFile, "utf8"))
              if (!isRecord(parsed) || typeof parsed["password"] !== "string" || parsed["password"] === "") {
                throw new Error("service credential unavailable")
              }
              client = OpenCode.make({
                baseUrl: url,
                headers: Service.headers({ url, auth: { type: "basic", username: "opencode", password: parsed["password"] } }),
              })
              return requireClient().server.info(request())
            },
            (info) => info.pid === spawned.pid && info.version.replace(/^v/, "") === hostVersion,
          )
        }
        const service = await startHost()
        const providers = await waitFor(
          "native and loopback provider inventory",
          () => requireClient().provider.list({ location }, request()),
          (list) => list.data.some((provider) => provider.id === PROVIDER)
            && list.data.some((provider) => provider.id === HISTORICAL_PROVIDER)
            && list.data.some((provider) => provider.id === LOOPBACK),
        )
        await waitFor(
          "sentinel model published",
          modelList,
          (models) => modelsText(models).some((row) => row.startsWith("nd-delegate")),
        )
        // REQ-HARN-33: the historical Provider's rows exist, are enabled for
        // stored-ref resolution and deprecated so no picker offers them.
        const historical = (await modelList()).filter((model) => model.providerID === HISTORICAL_PROVIDER)
        if (historical.length === 0) throw new Error("historical alias rows were not published")
        for (const row of historical) {
          if (row.enabled !== true || row.status !== "deprecated") {
            throw new Error(`historical alias row ${row.id} is ${row.status}/${String(row.enabled)}, expected deprecated/enabled`)
          }
        }
        if (!historical.some((row) => row.id === "nd-delegate")) {
          throw new Error(`historical alias inventory carries no sentinel: ${historical.map((row) => row.id).join(", ")}`)
        }
        const aliasProvider = providers.data.find((provider) => provider.id === HISTORICAL_PROVIDER)
        if (
          aliasProvider?.canonical !== PROVIDER ||
          aliasProvider.integrationID !== PROVIDER ||
          aliasProvider.activation !== "enabled"
        ) {
          throw new Error(`historical Provider record is not a canonical enabled alias: ${JSON.stringify(aliasProvider)}`)
        }

        const sentinel = await createSession({ agent: "mh73-role", model: { providerID: PROVIDER, id: "nd-delegate" }, title: "MH73 sentinel" })
        trackedSessions.push(sentinel.id)
        await promptTurn(sentinel.id, "MH73-SENTINEL", "MH73-SENTINEL")
        const afterSentinel = modelsText(await modelList())

        const hydrate = await createSession({ agent: "mh73-role", model: HYDROGEN, title: "MH73 hydrate" })
        trackedSessions.push(hydrate.id)
        await promptTurn(hydrate.id, "MH73-HYDRATE", "MH73-HYDRATE")
        const published = await waitFor(
          "Hydrogen xhigh published to model.list",
          modelList,
          (models) => hydrogenRow(models)?.variants.some((variant) => variant.id === "xhigh") === true,
        )
        const hydrogen = hydrogenRow(published)
        if (hydrogen === undefined || !hydrogen.variants.some((variant) => variant.id === "xhigh")) {
          throw new Error(`model.list did not publish Hydrogen xhigh: ${modelsText(published).join(", ")}`)
        }

        const root = await createSession({ agent: "mh73-role", model: HYDROGEN_XHIGH, title: "MH73 native root" })
        trackedSessions.push(root.id)
        if (root.parentID !== undefined) throw new Error(`root session has parentID ${String(root.parentID)}`)
        if (root.agent !== "mh73-role") throw new Error(`root agent ${String(root.agent)} != mh73-role`)
        if (refText(root.model) !== agentModel) throw new Error(`root request ${refText(root.model)} != ${agentModel}`)
        const rootMessages = await promptTurn(root.id, "MH73-ROOT-MARKER", "MH73-ROOT-MARKER")
        const rootAfter = await requireClient().session.get({ sessionID: root.id }, request())
        if (rootAfter.parentID !== undefined) throw new Error(`root reread has parentID ${String(rootAfter.parentID)}`)
        if (rootAfter.agent !== "mh73-role") throw new Error(`root reread agent ${String(rootAfter.agent)} != mh73-role`)
        if (refText(rootAfter.model) !== agentModel) {
          throw new Error(`root reread model ${refText(rootAfter.model)} != ${agentModel}`)
        }
        const rootResolved = lastAssistantModel(rootMessages)
        if (refText(rootResolved) !== agentModel) {
          throw new Error(`root resolved model ${refText(rootResolved)} != ${agentModel}`)
        }
        routeRows.push({
          path: "root",
          driveOrigin: "root-session-selection",
          sessionID: root.id,
          parentID: null,
          agent: rootAfter.agent ?? null,
          requested: { source: "session.model", ref: refText(rootAfter.model) },
          resolved: refText(rootResolved),
          permissionsInherited: null,
          ownership: null,
          notices: 0,
          markerReturned: assistantText(rootMessages).includes("MH73-ROOT-MARKER"),
          observedToolParts: toolParts(rootMessages).map((part) => part.name),
          selection: null,
          foreignPrompts: 0,
          foreignConfigWrites: [],
        })

        // REQ-HARN-33 installed-host read-compat: the historical Provider is
        // not sentinel-only. Its concrete rows clone the SAME scope-valid
        // catalog the canonical Provider learned, are `enabled` so a stored
        // ref resolves, and are `deprecated` so every pinned picker filter
        // (`status !== "deprecated"`, tui `dialog-model.tsx:95`; app global
        // sync `utils.ts:73`) omits them while the canonical row stays
        // selectable.
        const historicalModels = await waitFor(
          "historical concrete alias rows",
          modelList,
          (models) => {
            const row = models.find((model) => model.providerID === HISTORICAL_PROVIDER && model.id === "gemini-3.8-flash")
            return row !== undefined && row.variants.some((variant) => variant.id === "high")
          },
        )
        const aliasConcrete = historicalModels.find(
          (model) => model.providerID === HISTORICAL_PROVIDER && model.id === "gemini-3.8-flash",
        )
        const canonicalConcrete = historicalModels.find(
          (model) => model.providerID === PROVIDER && model.id === "gemini-3.8-flash",
        )
        if (aliasConcrete === undefined || canonicalConcrete === undefined) {
          throw new Error("the scope-valid catalog did not project gemini-3.8-flash on both Provider IDs")
        }
        if (aliasConcrete.status !== "deprecated" || aliasConcrete.enabled !== true) {
          throw new Error(`alias concrete row is ${aliasConcrete.status}/${String(aliasConcrete.enabled)}, expected deprecated/enabled`)
        }
        if (aliasConcrete.canonical !== PROVIDER) {
          throw new Error(`alias concrete row canonical ${String(aliasConcrete.canonical)} != ${PROVIDER}`)
        }
        if (canonicalConcrete.status === "deprecated") {
          throw new Error("canonical concrete row is deprecated; the picker would omit the canonical selection")
        }
        const variantIDs = (row: ModelInfo): string => row.variants.map((variant) => variant.id).join(",")
        if (variantIDs(aliasConcrete) !== variantIDs(canonicalConcrete)) {
          throw new Error(`alias clone variants ${variantIDs(aliasConcrete)} != canonical ${variantIDs(canonicalConcrete)}`)
        }
        // No fabricated vendor rows: every non-sentinel alias id has a
        // canonical row in the same learned inventory.
        for (const row of historicalModels.filter((model) => model.providerID === HISTORICAL_PROVIDER)) {
          if (row.id === "nd-delegate") continue
          if (!historicalModels.some((model) => model.providerID === PROVIDER && model.id === row.id)) {
            throw new Error(`alias row ${row.id} has no canonical observed row`)
          }
        }

        // A host-side switch persists the concrete historical ref on an
        // existing trajectory. The alias language hook must deliver that
        // request to the same canonical driver and the SAME foreign session,
        // with the concrete model and effort confirmed on the wire.
        const legacyRoot = await createSession({ agent: "mh73-role", model: HYDROGEN_XHIGH, title: "MH73 historical continuation" })
        trackedSessions.push(legacyRoot.id)
        await promptTurn(legacyRoot.id, "MH73-LEGACY-SEED", "MH73-LEGACY-SEED")
        const seedFrames = readWire(wire)
        const seedPrompt = seedFrames.find((frame) => isTurnPrompt(frame, "MH73-LEGACY-SEED"))
        if (seedPrompt === undefined) throw new Error("historical continuation seed did not reach the foreign driver")
        const legacyForeign = wireSessionId(seedPrompt)
        if (legacyForeign === undefined) throw new Error("historical continuation seed has no foreign session id")
        const newBeforeSwitch = seedFrames.filter((frame) => wireMethod(frame) === "session/new").length
        const lineBeforeSwitch = seedFrames.at(-1)?.line ?? 0

        const legacyFlash = { providerID: HISTORICAL_PROVIDER, id: "gemini-3.8-flash", variant: "medium" } as const
        const legacyMarker = "MH73-LEGACY-CONTINUE"
        await requireClient().session.switchModel({
          sessionID: legacyRoot.id,
          model: legacyFlash,
        }, request())
        const switchedRoot = await requireClient().session.get({ sessionID: legacyRoot.id }, request())
        if (refText(switchedRoot.model) !== refText(legacyFlash)) {
          throw new Error(`switchModel persisted ${refText(switchedRoot.model)}, expected ${refText(legacyFlash)}`)
        }
        const legacyTurn = await promptTurn(legacyRoot.id, legacyMarker, legacyMarker)
        const legacyReply = assistantMessages(legacyTurn).find((message) =>
          message.content.some((part) => part.type === "text" && part.text.includes(legacyMarker)),
        )
        if (refText(legacyReply?.model) !== refText(legacyFlash)) {
          throw new Error(`historical continuation resolved ${refText(legacyReply?.model)}, expected ${refText(legacyFlash)}`)
        }
        const continuationFrames = readWire(wire)
        const continuationPrompt = continuationFrames.find((frame) => isTurnPrompt(frame, legacyMarker))
        if (continuationPrompt === undefined) throw new Error("historical continuation did not reach the foreign driver")
        if (wireSessionId(continuationPrompt) !== legacyForeign) {
          throw new Error("historical continuation minted a replacement foreign session")
        }
        const newAfterSwitch = continuationFrames.filter((frame) => wireMethod(frame) === "session/new").length
        if (newAfterSwitch !== newBeforeSwitch) {
          throw new Error(`historical continuation issued ${newAfterSwitch - newBeforeSwitch} foreign session/new frame(s)`)
        }
        const continuationWrites = configWritesForSession(continuationFrames, legacyForeign)
          .filter((frame) => frame.line > lineBeforeSwitch)
          .flatMap((frame) => {
            const params = wireParams(frame)
            return params !== undefined && typeof params["configId"] === "string" && typeof params["value"] === "string"
              ? [`${params["configId"]}=${params["value"]}`]
              : []
          })
        if (!continuationWrites.includes("model=gemini-3.8-flash")) {
          throw new Error(`historical continuation did not confirm the concrete model: ${JSON.stringify(continuationWrites)}`)
        }
        if (!continuationWrites.includes("thinking_level=medium")) {
          throw new Error(`historical continuation did not confirm the concrete effort: ${JSON.stringify(continuationWrites)}`)
        }

        // Absent catalog / stale stored ref: the never-advertised model must
        // not be minted into either Provider. The host resolves a stored ref
        // against its projected inventory BEFORE any plugin hook
        // (`session/runner/model.ts` ModelUnavailableError), so the turn must
        // fail at host lookup with zero foreign traffic. This is the exact
        // limitation for a model that is no longer projected at all — the
        // binding cannot rescue a row the host does not have.
        const absentID = "gemini-9-absent"
        const absentInventory = await modelList()
        if (absentInventory.some((model) => model.id === absentID)) {
          throw new Error(`the ${absentID} model was minted into the inventory without catalog evidence`)
        }
        await requireClient().session.switchModel({
          sessionID: legacyRoot.id,
          model: { providerID: HISTORICAL_PROVIDER, id: absentID, variant: "high" },
        }, request())
        const absentStart = readWire(wire).length
        await requireClient().session.prompt({ sessionID: legacyRoot.id, text: "MH73-ABSENT-MARKER" }, request())
        const absentFailure = `Model unavailable: ${HISTORICAL_PROVIDER}/${absentID}`
        await waitFor(
          "absent historical ref host refusal",
          async () => readFileSync(hostStderr, "utf8").split("\n").find((line) =>
            line.includes("SessionRunnerModel.ModelUnavailableError") &&
            line.includes(absentFailure) &&
            line.includes(`sessionID=${legacyRoot.id}`),
          ),
          (line) => line !== undefined,
        )
        const absentFrames = readWire(wire).slice(absentStart)
        if (absentFrames.some((frame) => wireMethod(frame) === "session/prompt" || wireMethod(frame) === "session/new")) {
          throw new Error("absent historical ref reached the foreign driver instead of failing at host lookup")
        }

        const namedAgent = await requireClient().agent.get({ agentID: "mh73-role", location }, request())
        const namedAgentModel = namedAgent.data.model

        const observeJobOwnership = async (
          label: string,
          parentID: string,
          description: string,
        ): Promise<HostChildOwnership> => {
          const routeJobs = await waitFor(
            `${label} Job.Subagent`,
            () => requireClient().experimental.job.list({ sessionID: parentID, descendants: true, kind: "subagent" }, request()),
            (jobs) => findSubagentJob(jobs, description) !== undefined,
          )
          const job = findSubagentJob(routeJobs, description)
          if (job === undefined) throw new Error(`${label}: Job.Subagent disappeared`)
          return {
            kind: "job",
            status: job.status,
            sessionID: job.sessionID,
            childSessionID: job.childSessionID,
            agent: job.agent,
          }
        }

        const sessionActivity = (time: SessionInfo["time"]): "running" | "idle" => {
          // 2.4.2 exposes a durable execution start; 2.1.4 exposes only the
          // completion marker. Either way the parentage row is the witness;
          // activity is recorded, never required to catch a transient window.
          if (time.busy !== undefined) return time.idle === undefined || time.busy > time.idle ? "running" : "idle"
          return time.idle === undefined ? "running" : "idle"
        }

        const observeSessionOwnership = async (
          label: string,
          parentID: string,
          expectedAgent: string,
        ): Promise<HostChildOwnership> => {
          const page = await waitFor(
            `${label} owned child session`,
            () => requireClient().session.list({ parentID, limit: 50 }, request()),
            (listed) => listed.data.length === 1,
          )
          const child = page.data[0]
          if (child === undefined) throw new Error(`${label}: owned child session disappeared`)
          if (child.parentID !== parentID) {
            throw new Error(`${label}: child session parentID ${String(child.parentID)} != ${parentID}`)
          }
          if (child.agent !== expectedAgent) {
            throw new Error(`${label}: child session agent ${String(child.agent)} != ${expectedAgent}`)
          }
          return {
            kind: "session",
            status: "parented",
            activity: sessionActivity(child.time),
            sessionID: parentID,
            childSessionID: child.id,
            agent: expectedAgent,
          }
        }

        const backgroundJob: HostContract = {
          id: "background",
          carrierFor: () => "background-notice",
          drive: async (input) => {
            await input.start()
            return observeJobOwnership(input.label, input.parentID, input.description)
          },
          assertChildTool: ({ label, childID, part }) => {
            if (part.state.status !== "completed") throw new Error(`${label}: subagent tool part is not completed`)
            const metadata = isRecord(part.state.metadata) ? part.state.metadata : undefined
            if (metadata?.["status"] !== "running") {
              throw new Error(`${label}: immediate tool part metadata.status ${String(metadata?.["status"])} != running`)
            }
            if (metadata?.["sessionID"] !== childID) {
              throw new Error(`${label}: immediate tool part metadata.sessionID ${String(metadata?.["sessionID"])} != ${childID}`)
            }
            const text = toolContentText(part)
            if (!text.includes("working in the background")) {
              throw new Error(`${label}: immediate tool part lost the background-working content: ${snippet(text)}`)
            }
            if (!text.includes(childID)) throw new Error(`${label}: immediate tool part did not name child ${childID}`)
          },
          awaitDelivery: async ({ label, parentID, childMarker, wakeMarker }) => {
            const noticed = await waitFor(
              `${label} terminal background-result notice`,
              () => messageRows(parentID),
              (rows) => terminalCarriers(rows, childMarker).some((carrier) => carrier.kind === "background-notice"),
            )
            const carrier = terminalCarriers(noticed, childMarker).find((candidate) => candidate.kind === "background-notice")
            if (carrier === undefined) throw new Error(`${label}: background-result notice disappeared`)
            const woken = await waitFor(
              `${label} parent wake`,
              () => messageRows(parentID),
              (rows) => assistantText(rows).includes(wakeMarker),
            )
            return { carrier, rows: woken }
          },
        }

        const foregroundCarrier = (shape: DeliverableShape): TerminalCarrierKind =>
          shape === "subagent-tool" ? "completed-subagent-tool" : "synthetic-subagent-message"

        const foregroundSession: HostContract = {
          id: "foreground",
          carrierFor: foregroundCarrier,
          drive: async (input) => {
            const [ownership] = await Promise.all([
              observeSessionOwnership(input.label, input.parentID, input.expectedAgent),
              input.start(),
            ])
            return ownership
          },
          assertChildTool: ({ label, childID, part }) => {
            if (part.state.status !== "completed") throw new Error(`${label}: subagent tool part is not completed`)
            const metadata = isRecord(part.state.metadata) ? part.state.metadata : undefined
            if (metadata?.["sessionID"] !== childID) {
              throw new Error(`${label}: tool part metadata.sessionID ${String(metadata?.["sessionID"])} != ${childID}`)
            }
            if (metadata?.["status"] === "running") {
              throw new Error(`${label}: foreground child was reported running after completion`)
            }
            const text = toolContentText(part)
            if (!text.includes(SUBAGENT_MARKUP) || !text.includes('state="completed"')) {
              throw new Error(`${label}: foreground tool part lost completed subagent content: ${snippet(text)}`)
            }
            if (text.includes("working in the background")) {
              throw new Error(`${label}: foreground child unexpectedly claimed background execution`)
            }
            if (!text.includes(childID)) throw new Error(`${label}: tool part did not name child ${childID}`)
          },
          awaitDelivery: async ({ label, parentID, childMarker, shape }) => {
            const expected = foregroundCarrier(shape)
            const delivered = await waitFor(
              `${label} terminal ${expected} carrier`,
              () => messageRows(parentID),
              (rows) => terminalCarriers(rows, childMarker).some((carrier) => carrier.kind === expected),
            )
            const carrier = terminalCarriers(delivered, childMarker).find((candidate) => candidate.kind === expected)
            if (carrier === undefined) throw new Error(`${label}: ${expected} carrier disappeared`)
            return { carrier, rows: delivered }
          },
        }

        const hostContract: HostContract = hostContractId === "background" ? backgroundJob : foregroundSession

        const assertSettledTerminalCensus = async (
          routes: readonly DrivenChildRoute[],
        ): Promise<TerminalCensusRow[]> => {
          const census: TerminalCensusRow[] = []
          for (const route of routes) {
            const rows = await messageRows(route.parentID)
            const carriers = terminalCarriers(rows, route.spec.childMarker)
            const expectedKind = hostContract.carrierFor(deliverableShape(route.spec))
            const expected = carriers.filter((carrier) => carrier.kind === expectedKind)
            const alternates = carriers.filter((carrier) => carrier.kind !== expectedKind)
            if (expected.length !== 1) {
              throw new Error(
                `${route.spec.path}: settled parent ${route.parentID} carries ${expected.length} ${expectedKind} results, expected one`,
              )
            }
            if (alternates.length !== 0) {
              throw new Error(
                `${route.spec.path}: settled parent ${route.parentID} carries alternate terminal carriers ${JSON.stringify(alternates.map((carrier) => carrier.kind))}`,
              )
            }
            const carrier = expected[0]
            if (carrier === undefined) throw new Error(`${route.spec.path}: settled terminal carrier disappeared`)
            if (!carrier.text.includes(route.spec.childMarker)) {
              throw new Error(`${route.spec.path}: settled ${expectedKind} did not return ${route.spec.childMarker}`)
            }
            if (!carrier.text.includes('state="completed"')) {
              throw new Error(`${route.spec.path}: settled ${expectedKind} state was not completed`)
            }
            if (!carrier.text.includes(`sessionID="${route.childID}"`)) {
              throw new Error(`${route.spec.path}: settled ${expectedKind} did not name child ${route.childID}`)
            }
            census.push({
              path: route.spec.path,
              parentID: route.parentID,
              childID: route.childID,
              carrier: expectedKind,
              carriers: carriers.map((candidate) => candidate.kind).sort(),
            })
          }
          return census
        }

        const driveChildRoute = async (spec: ChildRouteSpec): Promise<DrivenChildRoute> => {
          const parent = await createSession({
            agent: "mh73-driver",
            model: spec.parentModel,
            title: spec.path,
            permissions: parentPermissions,
          })
          trackedSessions.push(parent.id)
          assertPermissions(spec.path, "parent", parent.permissions, parentPermissions)
          const ownership = await hostContract.drive({
            label: spec.path,
            parentID: parent.id,
            description: spec.description,
            expectedAgent: spec.expectedChildAgent,
            start: () => spec.drive.kind === "prompt"
              ? requireClient().session.prompt({ sessionID: parent.id, text: spec.drive.text }, request())
              : requireClient().session.command({ sessionID: parent.id, name: spec.drive.name, text: "" }, request()),
          })
          const child = await requireClient().session.get({ sessionID: ownership.childSessionID }, request())
          trackedSessions.push(child.id)
          if (spec.builtin !== undefined) {
            const parentMessages = await waitFor(
              `${spec.path} subagent tool part`,
              () => messageRows(parent.id),
              (rows) => completedSubagentPart(rows) !== undefined,
            )
            const part = completedSubagentPart(parentMessages)
            if (part === undefined || part.state.status !== "completed") {
              throw new Error(`${spec.path}: subagent tool part missing`)
            }
            hostContract.assertChildTool({ label: spec.path, childID: child.id, part })
            const toolInput = part.state.input
            if (Object.hasOwn(toolInput, "background")) throw new Error(`${spec.path}: builtin input unexpectedly carries background`)
            if (toolInput["agent"] !== "mh73-role") throw new Error(`${spec.path}: builtin agent input ${String(toolInput["agent"])}`)
            if (toolInput["prompt"] !== spec.childMarker) throw new Error(`${spec.path}: builtin prompt input ${String(toolInput["prompt"])}`)
            if (spec.builtin.explicitModel !== undefined) {
              if (toolInput["model"] !== spec.builtin.explicitModel) {
                throw new Error(`${spec.path}: builtin model input ${String(toolInput["model"])}`)
              }
            } else if (Object.hasOwn(toolInput, "model")) {
              throw new Error(`${spec.path}: named-agent input unexpectedly carries model ${String(toolInput["model"])}`)
            }
          }
          const childMessages = await waitFor(
            `${spec.path} child reply`,
            () => messageRows(child.id),
            (rows) => assistantText(rows).includes(spec.childMarker),
          )
          const delivery = await hostContract.awaitDelivery({
            label: spec.path,
            parentID: parent.id,
            childMarker: spec.childMarker,
            wakeMarker: spec.wakeMarker,
            shape: deliverableShape(spec),
          })
          const carrierText = delivery.carrier.text
          if (!carrierText.includes(spec.childMarker)) {
            throw new Error(`${spec.path}: terminal ${delivery.carrier.kind} did not return ${spec.childMarker}`)
          }
          if (!carrierText.includes('state="completed"')) {
            throw new Error(`${spec.path}: terminal ${delivery.carrier.kind} state was not completed`)
          }
          if (!carrierText.includes(`sessionID="${child.id}"`)) {
            throw new Error(`${spec.path}: terminal ${delivery.carrier.kind} did not name child ${child.id}`)
          }
          const resolved = refText(lastAssistantModel(childMessages))
          routeRows.push({
            path: spec.path,
            driveOrigin: spec.driveOrigin,
            sessionID: child.id,
            parentID: child.parentID ?? null,
            agent: child.agent ?? null,
            requested: spec.requested,
            resolved,
            permissionsInherited: sameJson(child.permissions, parent.permissions),
            ownership,
            notices: syntheticNotices(delivery.rows).length,
            markerReturned: carrierText.includes(spec.childMarker),
            observedToolParts: toolParts(delivery.rows).map((tool) => tool.name),
            selection: null,
            foreignPrompts: 0,
            foreignConfigWrites: [],
          })
          if (child.parentID !== parent.id) throw new Error(`${spec.path}: child parentID ${String(child.parentID)} != ${parent.id}`)
          if (child.agent !== spec.expectedChildAgent) {
            throw new Error(`${spec.path}: child agent ${String(child.agent)} != ${spec.expectedChildAgent}`)
          }
          if (!sameJson(child.model, HYDROGEN_XHIGH)) throw new Error(`${spec.path}: child model ${refText(child.model)}`)
          if (resolved !== agentModel) throw new Error(`${spec.path}: resolved model ${resolved} != ${agentModel}`)
          if (!sameJson(child.permissions, parent.permissions)) {
            throw new Error(`${spec.path}: child permissions did not inherit the anchored parent rules`)
          }
          const expectedOwnership = hostContract.id === "background" ? "job" : "session"
          const expectedStatus = hostContract.id === "background" ? "running" : "parented"
          if (ownership.kind !== expectedOwnership || ownership.status !== expectedStatus) {
            throw new Error(`${spec.path}: expected ${expectedOwnership}/${expectedStatus}, saw ${ownership.kind}/${ownership.status}`)
          }
          if (ownership.sessionID !== parent.id) throw new Error(`${spec.path}: child owner session ${ownership.sessionID} != ${parent.id}`)
          if (ownership.childSessionID !== child.id) throw new Error(`${spec.path}: owned child ${ownership.childSessionID} != ${child.id}`)
          if (ownership.agent !== spec.expectedChildAgent) throw new Error(`${spec.path}: owned child agent ${ownership.agent}`)
          if (spec.builtin !== undefined && !toolParts(delivery.rows).some((part) => part.name === "subagent")) {
            throw new Error(`${spec.path}: parent never exposed a subagent tool part`)
          }
          if (spec.path === "builtin-explicit") {
            explicitChild = child
            explicitChildMarker = spec.childMarker
          }
          return { spec, parentID: parent.id, childID: child.id }
        }

        const drivenChildren: DrivenChildRoute[] = []
        drivenChildren.push(await driveChildRoute({
          path: "builtin-explicit",
          driveOrigin: "builtin-explicit",
          parentModel: LOOPBACK_MODEL,
          drive: { kind: "prompt", text: "MH73-BUILTIN-EXPLICIT" },
          description: "MH73 builtin explicit",
          childMarker: "MH73-CHILD-EXPLICIT",
          expectedChildAgent: "mh73-role",
          requested: { source: "builtin.input.model", ref: commandModel },
          builtin: { explicitModel: commandModel },
          wakeMarker: "MH73-WAKE-ACK",
        }))
        drivenChildren.push(await driveChildRoute({
          path: "builtin-named-agent",
          driveOrigin: "builtin-named-agent",
          parentModel: LOOPBACK_MODEL,
          drive: { kind: "prompt", text: "MH73-BUILTIN-NAMED" },
          description: "MH73 builtin named",
          childMarker: "MH73-CHILD-NAMED",
          expectedChildAgent: "mh73-role",
          requested: { source: "agent.model", ref: refText(namedAgentModel) },
          builtin: {},
          wakeMarker: "MH73-WAKE-ACK",
        }))

        // Acceptance 7: a builtin `subagent` explicit historical selection is
        // refused by the typed `execute.before` guard before any child or
        // foreign prompt exists. The refusal is visible on the tool part.
        const legacyParent = await createSession({ agent: "mh73-driver", model: LOOPBACK_MODEL, title: "MH73 builtin legacy refusal" })
        trackedSessions.push(legacyParent.id)
        await requireClient().session.prompt({ sessionID: legacyParent.id, text: "MH73-BUILTIN-LEGACY" }, request())
        const legacyParentRows = await waitFor(
          "builtin legacy refusal tool part",
          () => messageRows(legacyParent.id),
          (rows) => toolParts(rows).some((part) => part.name === "subagent" && part.state.status === "error"),
        )
        const legacyPart = toolParts(legacyParentRows).find((part) => part.name === "subagent" && part.state.status === "error")
        if (legacyPart === undefined) throw new Error("builtin legacy refusal tool part missing")
        const legacyPartText = JSON.stringify(legacyPart.state)
        if (!legacyPartText.includes("legacy-namespace-refused")) {
          throw new Error(`builtin legacy refusal did not name the retired namespace: ${snippet(legacyPartText)}`)
        }
        const legacyChildren = await requireClient().session.list({ parentID: legacyParent.id, limit: 50 }, request())
        if (legacyChildren.data.length !== 0) {
          throw new Error(`builtin legacy refusal created ${legacyChildren.data.length} child session(s)`)
        }
        if (hostContract.id === "background") {
          const legacyJobs = await requireClient().experimental.job.list(
            { sessionID: legacyParent.id, descendants: true, kind: "subagent" },
            request(),
          )
          if (legacyJobs.length !== 0) {
            throw new Error(`builtin legacy refusal created ${legacyJobs.length} subagent job(s)`)
          }
        }
        if (readWire(wire).some((frame) => isChildTurnPrompt(frame, "MH73-CHILD-LEGACY"))) {
          throw new Error("builtin legacy refusal reached a foreign child prompt")
        }

        if (explicitChild === undefined) throw new Error("builtin-explicit child missing")
        const explicitChildSession = explicitChild
        const framesBeforeCompaction = readWire(wire)
        const explicitChildPrompt = framesBeforeCompaction.find((frame) => isChildTurnPrompt(frame, explicitChildMarker))
        if (explicitChildPrompt === undefined) throw new Error("builtin-explicit child foreign prompt missing")
        const explicitForeign = wireSessionId(explicitChildPrompt)
        if (explicitForeign === undefined) throw new Error("builtin-explicit foreign session id missing")
        explicitForeignPromptCount = promptsForSession(framesBeforeCompaction, explicitForeign).length
        await requireClient().session.compact({ sessionID: explicitChildSession.id }, request())
        const compacted = await waitFor(
          "builtin-explicit child compaction completed",
          () => messageRows(explicitChildSession.id),
          (rows) => rows.data.some((message) => message.type === "compaction" && message.status === "completed"),
        )
        const compactionMessage = compacted.data.find((message) => message.type === "compaction" && message.status === "completed")
        if (compactionMessage === undefined) throw new Error("compaction completion row missing")
        compactionForeignPromptCount = promptsForSession(readWire(wire), explicitForeign).length
        const explicitRow = routeRows.find((row) => row.path === "builtin-explicit")
        if (explicitRow === undefined) throw new Error("builtin-explicit route row missing")
        routeRows[routeRows.indexOf(explicitRow)] = { ...explicitRow, compactionForeignPrompts: compactionForeignPromptCount }

        drivenChildren.push(await driveChildRoute({
          path: "command-model",
          driveOrigin: "command-model",
          parentModel: LOOPBACK_MODEL,
          drive: { kind: "command", name: "mh73-command-model" },
          description: "MH73 command model",
          childMarker: "MH73-COMMAND-MODEL-MARKER",
          expectedChildAgent: "mh73-driver",
          requested: { source: "command.model", ref: commandModel },
          wakeMarker: "MH73-WAKE-ACK",
        }))
        drivenChildren.push(await driveChildRoute({
          path: "command-inherited",
          driveOrigin: "command-inherited",
          parentModel: HYDROGEN_XHIGH,
          drive: { kind: "command", name: "mh73-command-inherited" },
          description: "MH73 command inherited",
          childMarker: "MH73-COMMAND-INHERITED-MARKER",
          expectedChildAgent: "mh73-driver",
          requested: { source: "session.model", ref: agentModel },
          wakeMarker: "MH73-COMMAND-INHERITED-MARKER",
        }))
        const terminalCensus = await assertSettledTerminalCensus(drivenChildren)

        const frames = readWire(wire)
        const foreignPrompts = frames.filter((frame) => wireMethod(frame) === "session/prompt")
        const routeMarkers: Record<string, string> = {
          root: "MH73-ROOT-MARKER",
          "builtin-explicit": "MH73-CHILD-EXPLICIT",
          "builtin-named-agent": "MH73-CHILD-NAMED",
          "command-model": "MH73-COMMAND-MODEL-MARKER",
          "command-inherited": "MH73-COMMAND-INHERITED-MARKER",
        }
        for (const row of routeRows) {
          const marker = routeMarkers[row.path]
          if (marker === undefined) throw new Error(`${row.path}: no foreign prompt marker is registered for this route`)
          const promptFrame = row.path === "root"
            ? foreignPrompts.find((frame) => isTurnPrompt(frame, marker))
            : foreignPrompts.find((frame) => isChildTurnPrompt(frame, marker))
          if (promptFrame === undefined) throw new Error(`${row.path}: foreign session/prompt missing`)
          const foreignSession = wireSessionId(promptFrame)
          if (foreignSession === undefined) throw new Error(`${row.path}: foreign session id missing`)
          const prompts = promptsForSession(frames, foreignSession)
          const configWrites = configWritesForSession(frames, foreignSession)
            .flatMap((frame) => {
              const params = wireParams(frame)
              return params !== undefined && typeof params["configId"] === "string" && typeof params["value"] === "string"
                ? [`${params["configId"]}=${params["value"]}`]
                : []
            })
          const updated: RouteResult = { ...row, foreignPrompts: prompts.length, foreignConfigWrites: configWrites }
          routeRows[routeRows.indexOf(row)] = updated
          if (prompts.length !== 1) throw new Error(`${row.path}: expected one foreign session/prompt, saw ${prompts.length}`)
          if (!configWrites.includes("model=gemini-4-hydrogen")) throw new Error(`${row.path}: model not confirmed on the wire`)
          if (!configWrites.includes("thinking_level=xhigh")) throw new Error(`${row.path}: xhigh not confirmed on the wire`)
        }
        if (explicitForeignPromptCount !== 1) throw new Error(`builtin-explicit: expected one pre-compaction foreign prompt, saw ${explicitForeignPromptCount}`)
        if (compactionForeignPromptCount !== 1) throw new Error(`builtin-explicit: child compaction added a foreign prompt (${compactionForeignPromptCount})`)

        const fixtureByOrigin = new Map<string, (typeof hostRouteCases)[number]>()
        for (const route of hostRouteCases) {
          if (fixtureByOrigin.has(route.driveOrigin)) throw new Error(`host route fixtures duplicate drive origin ${route.driveOrigin}`)
          fixtureByOrigin.set(route.driveOrigin, route)
        }
        if (routeRows.length !== hostRouteCases.length) {
          throw new Error(`expected ${hostRouteCases.length} exercised routes, saw ${routeRows.length}`)
        }
        const routePaths = new Set(routeRows.map((row) => row.path))
        for (const expected of hostRouteCases) {
          if (!routePaths.has(expected.path)) throw new Error(`fixture route ${expected.path} was not exercised`)
        }
        for (const row of routeRows) {
          const expected = fixtureByOrigin.get(row.driveOrigin)
          if (expected === undefined) throw new Error(`${row.path}: no fixture route for drive origin ${row.driveOrigin}`)
          if (expected.path !== row.path) throw new Error(`${row.path}: fixture path ${expected.path} does not match drive origin`)
          if (fixtureModelText(expected.requested) !== row.requested.ref) {
            throw new Error(`${row.path}: host request ${row.requested.ref} != fixture request ${fixtureModelText(expected.requested)}`)
          }
          if (fixtureModelText(expected.resolved) !== row.resolved) {
            throw new Error(`${row.path}: host resolved ${row.resolved} != fixture resolved ${fixtureModelText(expected.resolved)}`)
          }
        }

        const selectionReceipts = readSelectionReceipts(selectionLog)
        const tracked = new Set(trackedSessions)
        for (const receipt of selectionReceipts) {
          if (!tracked.has(receipt.sessionID)) {
            throw new Error(`selection journal:${receipt.line}: receipt for untracked session ${receipt.sessionID}`)
          }
        }
        const receiptsBySession = new Map<string, SelectionReceipt[]>()
        for (const receipt of selectionReceipts) {
          const rows = receiptsBySession.get(receipt.sessionID) ?? []
          rows.push(receipt)
          receiptsBySession.set(receipt.sessionID, rows)
        }
        for (const row of routeRows) {
          const expected = fixtureByOrigin.get(row.driveOrigin)
          if (expected === undefined) throw new Error(`${row.path}: no fixture route for drive origin ${row.driveOrigin}`)
          const sessionReceipts = (receiptsBySession.get(row.sessionID) ?? []).filter((receipt) => receipt.kind === "primary")
          if (sessionReceipts.length !== 1) {
            throw new Error(`${row.path}: expected exactly one primary selection receipt for ${row.sessionID}, saw ${sessionReceipts.length}`)
          }
          const receipt = sessionReceipts[0]
          if (receipt === undefined) throw new Error(`${row.path}: selection receipt disappeared`)
          if (receipt.kind !== expected.kind) {
            throw new Error(`${row.path}: receipt kind ${receipt.kind} != ${expected.kind}`)
          }
          if (receipt.agent !== row.agent) throw new Error(`${row.path}: receipt agent ${receipt.agent} != ${String(row.agent)}`)
          if (receipt.origin !== expected.productionOrigin) {
            throw new Error(`${row.path}: receipt origin ${receipt.origin} != ${expected.productionOrigin}`)
          }
          if (hostContract.id === "foreground") {
            if (receipt.requested !== null) {
              throw new Error(`${row.path}: foreground receipt requested ${String(receipt.requested)} != null`)
            }
          } else if (receipt.requested !== row.requested.ref) {
            throw new Error(`${row.path}: receipt requested ${String(receipt.requested)} != host request ${row.requested.ref}`)
          }
          if (receipt.resolved !== row.resolved) {
            throw new Error(`${row.path}: receipt resolved ${receipt.resolved} != host resolved ${row.resolved}`)
          }
          const confirmedModel = receipt.confirmed.model
          const confirmedEffort = receipt.confirmed.effort
          if (confirmedModel === null) throw new Error(`${row.path}: receipt carries no confirmed model`)
          if (confirmedEffort === null) throw new Error(`${row.path}: receipt carries no confirmed effort`)
          const modelValue = configWriteValue(row.foreignConfigWrites, "model", row.path)
          const effortValue = configWriteValue(row.foreignConfigWrites, "thinking_level", row.path)
          if (confirmedModel.appliedState !== "confirmed") {
            throw new Error(`${row.path}: confirmed model state ${confirmedModel.appliedState} != confirmed`)
          }
          if (confirmedModel.applied !== modelValue) {
            throw new Error(`${row.path}: confirmed model ${String(confirmedModel.applied)} != wire ${modelValue}`)
          }
          if (confirmedModel.requested !== relativeRef(row.path, row.requested.ref)) {
            throw new Error(`${row.path}: confirmed model requested ${confirmedModel.requested} != ${relativeRef(row.path, row.requested.ref)}`)
          }
          if (confirmedModel.resolvedEffort !== effortValue) {
            throw new Error(`${row.path}: resolved effort ${String(confirmedModel.resolvedEffort)} != wire ${effortValue}`)
          }
          if (confirmedEffort.appliedState !== "confirmed") {
            throw new Error(`${row.path}: confirmed effort state ${confirmedEffort.appliedState} != confirmed`)
          }
          if (confirmedEffort.applied !== effortValue) {
            throw new Error(`${row.path}: confirmed effort ${String(confirmedEffort.applied)} != wire ${effortValue}`)
          }
          if (confirmedEffort.requested !== effortValue) {
            throw new Error(`${row.path}: confirmed effort requested ${confirmedEffort.requested} != ${effortValue}`)
          }
          const summary: SelectionSummary = {
            journalLine: receipt.line,
            origin: receipt.origin,
            requested: receipt.requested,
            resolved: receipt.resolved,
            confirmed: receipt.confirmed,
          }
          routeRows[routeRows.indexOf(row)] = { ...row, selection: summary }
        }

        const allSessions = [...new Set(trackedSessions)]
        const forbiddenToolParts: string[] = []
        const observedToolParts = new Set<string>()
        for (const sessionID of allSessions) {
          const rows = await requireClient().message.list({ sessionID }, request())
          for (const part of toolParts(rows)) {
            observedToolParts.add(part.name)
            if (part.name === "delegate-devin" || part.name === "hivemind-delegate") {
              forbiddenToolParts.push(`${sessionID}:${part.name}`)
            }
          }
        }
        if (forbiddenToolParts.length > 0) throw new Error(`delegate compatibility tool parts observed: ${forbiddenToolParts.join(", ")}`)

        const loopbackRows = readNdjson(loopbackLog, "loopback")
        for (const { line, value } of loopbackRows) {
          const tools = value["tools"]
          if (tools === undefined) continue
          if (!Array.isArray(tools)) throw new Error(`loopback:${line}: tools must be an array`)
          for (const tool of tools) {
            if (typeof tool !== "string") throw new Error(`loopback:${line}: tool names must be strings`)
            availableTools.add(tool)
          }
        }
        if (!availableTools.has("subagent")) throw new Error("loopback provider never saw the subagent tool")

        const namedChild = routeRows.find((row) => row.path === "builtin-named-agent")
        const namedPrompt = frames.find((frame) => isChildTurnPrompt(frame, "MH73-CHILD-NAMED"))
        const namedForeign = namedPrompt === undefined ? undefined : wireSessionId(namedPrompt)
        if (namedChild === undefined || namedForeign === undefined) throw new Error("named child trajectory is missing")
        const historicalTrajectories = [
          { sessionID: legacyRoot.id, foreignID: legacyForeign, parentID: null, previous: legacyMarker, next: "MH75-COLD-ROOT" },
          { sessionID: namedChild.sessionID, foreignID: namedForeign, parentID: namedChild.parentID, previous: "MH73-CHILD-NAMED", next: "MH75-COLD-CHILD" },
        ]
        for (const trajectory of historicalTrajectories) {
          await requireClient().session.switchModel({ sessionID: trajectory.sessionID, model: legacyFlash }, request())
        }
        if (host === undefined) throw new Error("initial host was not started")
        await stopHost(host)
        const beforeRestart = readWire(wire).length
        const restarted = await startHost()
        if (restarted.pid === service.pid) throw new Error("cold host reused the initial service")
        await waitFor(
          "historical model restored after restart",
          modelList,
          (models) => models.some((model) => model.providerID === HISTORICAL_PROVIDER && model.id === legacyFlash.id),
        )
        for (const trajectory of historicalTrajectories) {
          const { sessionID, parentID, foreignID, previous, next } = trajectory
          const persisted = await requireClient().session.get({ sessionID }, request())
          if (refText(persisted.model) !== refText(legacyFlash) || (persisted.parentID ?? null) !== parentID) {
            throw new Error(`${next}: host did not restore the historical selection and parentage`)
          }
          const rows = await promptTurn(sessionID, next, next)
          const reply = assistantMessages(rows).find((message) => message.content.some(
            (part) => part.type === "text" && part.text.includes(next),
          ))
          if (refText(reply?.model) !== refText(legacyFlash)) throw new Error(`${next}: historical model did not drive the reply`)
          const resumed = readWire(wire).slice(beforeRestart)
          const loads = resumed.filter((frame) => wireMethod(frame) === "session/load" && wireSessionId(frame) === foreignID)
          const prompts = promptsForSession(resumed, foreignID)
          const load = loads[0]
          const prompt = prompts[0]
          if (load === undefined || loads.length !== 1 || prompt === undefined || prompts.length !== 1 || load.line >= prompt.line) {
            throw new Error(`${next}: expected one load then one prompt on ${foreignID}, saw ${loads.length} loads and ${prompts.length} prompts`)
          }
          if (!isTurnPrompt(prompt, next) || wirePromptText(prompt).includes(previous)) {
            throw new Error(`${next}: new input was lost or acknowledged input was resent`)
          }
          const replayed = resumed.some((frame) => {
            const update = wireParams(frame)?.update
            return wireMethod(frame) === "session/update" && wireSessionId(frame) === foreignID
              && frame.line > load.line && frame.line < prompt.line
              && isRecord(update) && update.sessionUpdate === "user_message_chunk"
              && isRecord(update.content) && typeof update.content.text === "string" && update.content.text.includes(previous)
          })
          if (!replayed) throw new Error(`${next}: foreign load did not replay the recorded input`)
          if (parentID !== null) {
            const writes = configWritesForSession(resumed, foreignID)
              .filter((frame) => frame.line > load.line && frame.line < prompt.line)
              .map((frame) => `${String(wireParams(frame)?.configId)}=${String(wireParams(frame)?.value)}`)
            if (!writes.includes(`model=${legacyFlash.id}`) || !writes.includes(`thinking_level=${legacyFlash.variant}`)) {
              throw new Error(`${next}: historical model and effort were not applied before the child prompt: ${writes.join(", ")}`)
            }
          }
        }
        if (readWire(wire).slice(beforeRestart).some((frame) => wireMethod(frame) === "session/new")) {
          throw new Error("historical continuation minted a replacement foreign session")
        }

        for (const providerID of [PROVIDER, HISTORICAL_PROVIDER]) {
          const collision = join(createdRunDir, `collision-${providerID}`)
          mkdirSync(collision)
          const contender = {
            ...config.providers[LOOPBACK],
            models: {
              "external-model": {
                ...config.providers[LOOPBACK].models["mh73-scripted"],
                name: "External collision witness",
                modelID: "external-model",
              },
            },
          }
          const probe = Bun.spawn([OPENCODE, "models", "--standalone", "--print-logs"], {
            cwd: collision,
            env: {
              ...env,
              HOME: join(collision, "home"),
              TMPDIR: collision,
              XDG_CONFIG_HOME: join(collision, "config"),
              XDG_DATA_HOME: join(collision, "data"),
              XDG_STATE_HOME: join(collision, "state"),
              XDG_CACHE_HOME: join(collision, "cache"),
              OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: config.plugins, providers: { [providerID]: contender } }),
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 30_000,
          })
          const [exit, output, diagnostics] = await Promise.all([
            probe.exited, new Response(probe.stdout).text(), new Response(probe.stderr).text(),
          ])
          const models = output.trim().split("\n")
          if (
            exit !== 0 || !models.includes(`${providerID}/external-model`) ||
            models.includes(`${PROVIDER}/nd-delegate`) || models.includes(`${HISTORICAL_PROVIDER}/nd-delegate`) ||
            !diagnostics.includes(`provider-collision: Provider ID \\"${providerID}\\"`)
          ) {
            throw new Error(`${providerID}: host did not withdraw Steward after a Provider collision: ${models.join(", ")}`)
          }
        }

        const versions = {
          host: service.version,
          client: packageVersion(repo, "@opencode/client"),
          plugin: packageVersion(repo, "@opencode/plugin"),
          schema: packageVersion(repo, "@opencode/schema"),
          package: packageVersion(repo, "ai"),
        }
        console.log(JSON.stringify({
          candidate: {
            digest: snapshot.digest,
            path: snapshot.path,
            createdUtc: snapshot.createdUtc,
            sourceHead: snapshot.sourceHead,
            sourceDirty: snapshot.sourceDirty,
          },
          versions,
          hostContract: { id: hostContract.id, hostVersion },
          terminalCensus,
          providers: providers.data.filter((provider) => [PROVIDER, HISTORICAL_PROVIDER, LOOPBACK].includes(provider.id)).map((provider) => provider.id),
          bootstrap: {
            sentinelModels: afterSentinel,
            publishedModels: modelsText(published),
            hydrogenVariants: hydrogen?.variants.map((variant) => variant.id) ?? [],
          },
          alias: {
            row: {
              id: aliasConcrete.id,
              status: aliasConcrete.status,
              enabled: aliasConcrete.enabled,
              canonical: aliasConcrete.canonical,
              variants: variantIDs(aliasConcrete),
            },
            continuation: {
              foreignSession: legacyForeign,
              newBeforeSwitch,
              newAfterSwitch,
              writes: continuationWrites,
            },
            coldContinuation: historicalTrajectories.map(({ sessionID, parentID, foreignID }) => ({ sessionID, parentID, foreignID })),
            refusedProviderCollisions: [PROVIDER, HISTORICAL_PROVIDER],
            absent: { model: absentID, failure: absentFailure },
          },
          routes: routeRows,
          selection: {
            journal: selectionLog.slice(createdRunDir.length + 1),
            receipts: selectionReceipts.map((receipt) => ({
              line: receipt.line,
              sessionID: receipt.sessionID,
              agent: receipt.agent,
              kind: receipt.kind,
              origin: receipt.origin,
              requested: receipt.requested,
              resolved: receipt.resolved,
              confirmed: receipt.confirmed,
            })),
            routes: routeRows.map((row) => ({
              path: row.path,
              sessionID: row.sessionID,
              selection: row.selection,
            })),
          },
          foreignPrompts: foreignPrompts.length,
          childTurnPrompts: routeRows.filter((row) => row.path !== "root").map((row) => ({ path: row.path, prompts: row.foreignPrompts })),
          observedToolParts: [...observedToolParts].sort(),
          availableTools: [...availableTools].sort(),
          loopbackCalls: loopbackRows.length,
          compaction: { before: explicitForeignPromptCount, after: compactionForeignPromptCount },
          runDir: process.env.MH73_KEEP === "1" ? createdRunDir : "removed",
        }, null, 2))
      } catch (error) {
        printDiagnostics()
        throw error
      } finally {
        if (host !== undefined) await stopHost(host)
        if (runDir !== undefined && process.env.MH73_KEEP !== "1") {
          if (ownsRunDir(runDir)) rmSync(runDir, { recursive: true, force: true })
          else console.error(`MH73 refused to remove unowned run directory ${runDir}`)
        }
      }
    },
    TEST_TIMEOUT_MS,
  )
})
