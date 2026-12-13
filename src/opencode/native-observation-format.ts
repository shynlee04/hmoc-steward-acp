import { diffLines } from "diff"
import type { AcpJson, AcpJsonObject } from "../acp"
import { asNumber, asString, standardDialect, type ForeignToolFacts, type WireDialect } from "../wire-dialect"

const SENSITIVE_PARAM_PATTERN =
  /(?:^|[_-])(?:token|key|secret|auth|password|passwd|pwd|sig|signature|credential|cred|session|sessionid|sid|jwt|bearer|code|oauth|apikey|api_key|access_token|refresh_token|id_token|client_secret|private_key)$|(?:access|refresh|id|auth|session|api|client|private)(?:Token|Key|Secret|Id|Signature|Credential)$|^(?:x-amz-(?:security-token|signature|credential))$/i

const EMBEDDED_URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>'"`)\]]+/gi

const RAW_USERINFO_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi

const RAW_SENSITIVE_PAIR_PATTERN =
  /([?&#])([^=&#\s]+)=([^&#\s]*)/g

const isSensitiveParamKey = (key: string): boolean => {
  const normalized = key.trim()
  if (normalized === "") return false
  return SENSITIVE_PARAM_PATTERN.test(normalized)
}

const sanitizeQueryString = (raw: string): { readonly changed: boolean; readonly text: string } => {
  if (raw === "") return { changed: false, text: "" }
  let changed = false
  const parts = raw.split("&").map((segment) => {
    const eq = segment.indexOf("=")
    if (eq === -1) return segment
    const rawKey = segment.slice(0, eq)
    let decodedKey = rawKey
    try {
      decodedKey = decodeURIComponent(rawKey)
    } catch {
      decodedKey = rawKey
    }
    if (!isSensitiveParamKey(decodedKey) && !isSensitiveParamKey(rawKey)) return segment
    changed = true
    return `${rawKey}=REDACTED`
  })
  return { changed, text: parts.join("&") }
}

const sanitizeHashString = (rawHash: string): { readonly changed: boolean; readonly text: string } => {
  if (rawHash === "" || !rawHash.includes("=")) return { changed: false, text: rawHash }
  const q = rawHash.indexOf("?")
  if (q !== -1) {
    const head = rawHash.slice(0, q + 1)
    const rest = sanitizeQueryString(rawHash.slice(q + 1))
    return { changed: rest.changed, text: `${head}${rest.text}` }
  }
  return sanitizeQueryString(rawHash)
}

const fallbackSanitizeUrl = (raw: string): string =>
  raw
    .replace(RAW_USERINFO_PATTERN, "$1")
    .replace(RAW_SENSITIVE_PAIR_PATTERN, (full, sep: string, key: string) =>
      isSensitiveParamKey(key) ? `${sep}${key}=REDACTED` : full,
    )

// Strips userinfo credentials and redacts sensitive query/fragment parameters
// across authority-bearing schemes while leaving clean URLs verbatim.
const sanitizeUrl = (raw: string): string => {
  const trimmed = raw.trim()
  if (trimmed === "") return raw
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return fallbackSanitizeUrl(raw)
  }
  const hasAuthority = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  if (!hasAuthority) return fallbackSanitizeUrl(raw)
  const hasUserinfo = parsed.username !== "" || parsed.password !== ""
  const rawSearch = parsed.search.startsWith("?") ? parsed.search.slice(1) : ""
  const cleanSearch = sanitizeQueryString(rawSearch)
  const rawHash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : ""
  const cleanHash = sanitizeHashString(rawHash)
  if (!hasUserinfo && !cleanSearch.changed && !cleanHash.changed) return raw
  parsed.username = ""
  parsed.password = ""
  const originAndPath = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  const searchPart = cleanSearch.text === "" ? "" : `?${cleanSearch.text}`
  const hashPart = rawHash === "" ? "" : `#${cleanHash.text}`
  return `${originAndPath}${searchPart}${hashPart}`
}

export const sanitizeUrlsInText = (text: string): string =>
  text.replace(EMBEDDED_URL_PATTERN, (match) => sanitizeUrl(match))

interface ObservationDiffBlock {
  readonly path: string
  readonly oldText?: string
  readonly newText: string
}

const parseObservationDiff = (block: AcpJson): ObservationDiffBlock | undefined => {
  if (block === null || typeof block !== "object" || Array.isArray(block)) return undefined
  if (block.type !== "diff") return undefined
  if (typeof block.path !== "string" || block.path === "" || /[\r\n]/.test(block.path)) return undefined
  if (typeof block.newText !== "string") return undefined
  if (block.oldText !== undefined && block.oldText !== null && typeof block.oldText !== "string") return undefined
  return {
    path: block.path,
    ...(typeof block.oldText === "string" ? { oldText: block.oldText } : {}),
    newText: block.newText,
  }
}

const splitDiffValue = (value: string): string[] => {
  const trimmed = value.endsWith("\n") ? value.slice(0, -1) : value
  if (trimmed === "") return []
  return trimmed.split("\n")
}

const formatHunkLines = (diff: ObservationDiffBlock): string[] => {
  const normalizedNew = sanitizeUrlsInText(diff.newText).replaceAll("\r\n", "\n")
  if (diff.oldText === undefined) {
    return splitDiffValue(normalizedNew).map((line) => `+${line}`)
  }
  const normalizedOld = sanitizeUrlsInText(diff.oldText).replaceAll("\r\n", "\n")
  const lines: string[] = []
  for (const change of diffLines(normalizedOld, normalizedNew)) {
    const prefix = change.added ? "+" : change.removed ? "-" : " "
    for (const line of splitDiffValue(change.value)) lines.push(`${prefix}${line}`)
  }
  return lines
}

// Formats ACP diff blocks into bounded unified-diff text for GenericTool
// observation cards without promoting edits onto OpenCode's ApplyPatch carrier.
export const formatObservationDiffs = (diffs: readonly AcpJson[], maxChars = 32_768): string | undefined => {
  const grouped = new Map<string, ObservationDiffBlock[]>()
  for (const raw of diffs) {
    const parsed = parseObservationDiff(raw)
    if (parsed === undefined) continue
    let list = grouped.get(parsed.path)
    if (list === undefined) grouped.set(parsed.path, list = [])
    list.push(parsed)
  }
  if (grouped.size === 0) return undefined
  const sections: string[] = []
  for (const [path, fileDiffs] of grouped) {
    const addOnly = fileDiffs.every((d) => d.oldText === undefined)
    const hunks: string[] = []
    for (const diff of fileDiffs) {
      const lines = formatHunkLines(diff)
      if (lines.length > 0) hunks.push(`@@\n${lines.join("\n")}`)
    }
    if (hunks.length === 0) continue
    const cleanPath = sanitizeUrlsInText(path)
    const header = addOnly ? `--- /dev/null\n+++ b/${cleanPath}` : `--- a/${cleanPath}\n+++ b/${cleanPath}`
    sections.push(`${header}\n${hunks.join("\n")}`)
  }
  if (sections.length === 0) return undefined
  const full = sections.join("\n\n")
  if (full.length <= maxChars) return full
  const suffix = "\n... (truncated)"
  return `${full.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}

export const sanitizeObservationSnapshotNamed = (named: AcpJsonObject): AcpJsonObject => {
  const out: AcpJsonObject = { ...named }
  if (typeof out.title === "string") out.title = sanitizeUrlsInText(out.title)
  if (typeof out.cwd === "string") out.cwd = sanitizeUrlsInText(out.cwd)
  if (Array.isArray(out.locations)) {
    out.locations = out.locations.map((loc) =>
      loc !== null && typeof loc === "object" && !Array.isArray(loc) && typeof loc.path === "string"
        ? { ...loc, path: sanitizeUrlsInText(loc.path) }
        : loc,
    )
  }
  return out
}

// Persisted provenance keeps a body's identity and measure, never the body.
export const compactDiffBlock = (block: AcpJson): AcpJson => {
  if (block === null || typeof block !== "object" || Array.isArray(block) || block.type !== "diff") return block
  const { oldText, newText, ...rest } = block
  return {
    ...rest,
    ...(typeof rest.path === "string" ? { path: sanitizeUrlsInText(rest.path) } : {}),
    ...(typeof newText === "string" ? { newLines: newText.split("\n").length } : {}),
    ...(typeof oldText === "string" ? { oldLines: oldText.split("\n").length } : {}),
  }
}

export const compactBlock = (block: AcpJson): AcpJson => {
  if (block === null || typeof block !== "object" || Array.isArray(block)) return block
  if (block.type === "diff") return compactDiffBlock(block)
  if (block.type === "resource") {
    return {
      type: "resource",
      ...(typeof block.uri === "string" ? { uri: sanitizeUrlsInText(block.uri) } : {}),
      ...(typeof block.name === "string" ? { name: sanitizeUrlsInText(block.name) } : {}),
      ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
      ...(typeof block.text === "string" ? { textChars: block.text.length } : {}),
    }
  }
  if (block.type === "image") {
    return {
      type: "image",
      ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
      ...(typeof block.uri === "string" ? { uri: sanitizeUrlsInText(block.uri) } : {}),
      ...(typeof block.dataBytes === "number" ? { dataBytes: block.dataBytes } : {}),
    }
  }
  if (block.type === "terminal") {
    return {
      type: "terminal",
      ...(typeof block.terminalId === "string" ? { terminalId: block.terminalId } : {}),
    }
  }
  return {
    ...(typeof block.type === "string" ? { type: block.type } : {}),
    ...(block.type === "text" && typeof block.text === "string" ? { textChars: block.text.length } : {}),
  }
}

const bodyChars = (value: AcpJson): number =>
  typeof value === "string" ? value.length : JSON.stringify(value).length

export const compactBody = (key: "rawInput" | "rawOutput", value: AcpJson): AcpJsonObject =>
  value === null || typeof value === "number" || typeof value === "boolean"
    ? { [key]: value }
    : { [`${key}Chars`]: bodyChars(value) }

// ACP kind can select a card without inventing a missing foreign tool name.
const kindCandidate = (kind: unknown): string | undefined =>
  kind === "execute" ? "shell"
    : kind === "read" ? "read"
    : kind === "search" ? "grep"
    : kind === "edit" ? "edit"
    : undefined

const SUBAGENT_SUMMARY_LIMIT = 96
const GENERIC_OBSERVATION_SUMMARY_LIMIT = 240

export const boundSummary = (value: string, maxChars = SUBAGENT_SUMMARY_LIMIT): string =>
  Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()).slice(0, maxChars).join("").trim()

const boundObservationText = (value: string): string =>
  boundSummary(value, GENERIC_OBSERVATION_SUMMARY_LIMIT)

// Preserve whitespace control chars as spaces in subagent descriptions/titles so URL
// tokens stay separated and repeated sanitizeUrlsInText passes remain idempotent.
const boundSubagentText = (value: string): string =>
  boundSummary(sanitizeUrlsInText(value).replace(/[\t\n\v\f\r\ufeff]+/g, " "))

const boundSubagentOptional = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined
  const bounded = boundSubagentText(value)
  return bounded === "" ? undefined : bounded
}

export const nonGenericSubagentTitle = (name: string | undefined, title: string): string =>
  title !== "" && (name === undefined || title !== `Run ${name}`) ? title : ""

export interface SubagentDescriptorInput {
  readonly name: string | undefined
  readonly title: unknown
  readonly rawInput: unknown
  readonly facts: ForeignToolFacts
}

// Unified precedence across all subagent tools so parent `Tool: subagent`
// `input.description` aligns with OpenCode's `taskSession` child-title prefix match.
export const subagentCardDescription = (input: SubagentDescriptorInput): string | undefined => {
  const nonGenericTitle = nonGenericSubagentTitle(input.name, boundSubagentText(asString(input.title) ?? ""))
  const optionDesc = boundSubagentText(input.facts.options?.description ?? "")
  const subagentType = boundSubagentText(input.facts.options?.subagentType ?? "")
  const rawInputFallback = boundSubagentText(asString(input.rawInput) ?? "")
  const primary = optionDesc || nonGenericTitle || subagentType || rawInputFallback
  return primary === "" ? undefined : primary
}

export const formatForeignChildTitle = (input: {
  readonly cardDescription?: string
  readonly childLabel?: string
  readonly subagentType?: string
  readonly startedTitle?: string
  readonly fallback?: string
  readonly preserveCardPrefix?: boolean
}): string | undefined => {
  const card = boundSubagentOptional(input.cardDescription)
  const label = boundSubagentOptional(input.childLabel)
  const started = boundSubagentOptional(input.startedTitle)
  const type = boundSubagentOptional(input.subagentType)
  const withType = (base: string): string =>
    type !== undefined && type !== base && !base.endsWith(`(${type})`) ? `${base} (${type})` : base
  if (input.preserveCardPrefix !== false) {
    const base = card ?? started ?? label ?? type
    if (base === undefined) return boundSubagentOptional(input.fallback)
    const secondary =
      label !== undefined && label !== base ? label : started !== undefined && started !== base ? started : undefined
    if (secondary !== undefined && !base.includes(secondary)) {
      const detail =
        type !== undefined && type !== base && type !== secondary && !secondary.includes(type)
          ? `${secondary} (${type})`
          : secondary
      return `${base} — ${detail}`
    }
    return withType(base)
  }
  const base = label ?? card ?? started ?? type
  return base === undefined ? boundSubagentOptional(input.fallback) : withType(base)
}

// Free-text queries and titles are not operation targets.
const genericObservationTarget = (facts: ForeignToolFacts): string => {
  const sanitizedUrl = facts.url === undefined ? undefined : sanitizeUrl(facts.url)
  const mcpTarget =
    facts.mcpServer !== undefined && facts.mcpTool !== undefined
      ? `${facts.mcpServer}/${facts.mcpTool}`
      : facts.mcpServer ?? facts.mcpTool
  const primary = [facts.path, facts.pattern, sanitizedUrl, facts.recipient, facts.observationTarget, mcpTarget].find(
    (value) => value !== undefined && value.trim() !== "",
  )
  if (primary !== undefined) return sanitizeUrlsInText(primary)
  const head = facts.command?.split("\n", 1)[0] ?? ""
  return head.trim() !== "" ? sanitizeUrlsInText(head) : ""
}

const genericObservationInput = (
  name: string | undefined,
  data: AcpJsonObject,
  facts: ForeignToolFacts,
  diffs: readonly AcpJson[] = [],
): AcpJsonObject => {
  const kind = boundObservationText(sanitizeUrlsInText(name ?? "")) || boundObservationText(typeof data.kind === "string" ? sanitizeUrlsInText(data.kind) : "") || "foreign tool"
  const parsedDiffs = diffs.map(parseObservationDiff).filter((d): d is ObservationDiffBlock => d !== undefined)
  const distinctDiffPaths = [...new Set(parsedDiffs.map((d) => sanitizeUrlsInText(d.path)))]
  const fallbackDiffTarget =
    distinctDiffPaths.length === 1
      ? distinctDiffPaths[0]!
      : distinctDiffPaths.length > 1
        ? `${distinctDiffPaths[0]!} (+${distinctDiffPaths.length - 1})`
        : ""
  const target = boundObservationText(genericObservationTarget(facts) || fallbackDiffTarget)
  const pathVal = boundObservationText(sanitizeUrlsInText(facts.path ?? distinctDiffPaths[0] ?? ""))
  const urlVal = facts.url === undefined ? "" : boundObservationText(sanitizeUrl(facts.url))
  const queryVal = facts.query === undefined ? "" : boundObservationText(sanitizeUrlsInText(facts.query))
  const patternVal = facts.pattern === undefined ? "" : boundObservationText(sanitizeUrlsInText(facts.pattern))
  const hunkCount = Math.max(parsedDiffs.length, facts.editHunkCount ?? 0)
  const multiDiffDescription =
    distinctDiffPaths.length > 1
      ? boundObservationText(`Edit ${distinctDiffPaths.length} files (${hunkCount} hunks): ${distinctDiffPaths.join(", ")}`)
      : hunkCount > 1
        ? boundObservationText(
            pathVal !== ""
              ? `Edit ${hunkCount} hunks in ${pathVal}`
              : `Edit ${hunkCount} hunks`,
          )
        : ""
  const explicitDesc = facts.options?.description === undefined ? "" : boundObservationText(sanitizeUrlsInText(facts.options.description))
  const rawTitle = typeof data.title === "string" ? boundObservationText(sanitizeUrlsInText(data.title)) : ""
  const usableTitle =
    rawTitle !== "" && rawTitle !== kind && (name === undefined || rawTitle !== `Run ${name}`) ? rawTitle : ""
  const description =
    multiDiffDescription ||
    explicitDesc ||
    (target !== "" ? boundObservationText(`${kind}: ${target}`) : "") ||
    (pathVal === "" && urlVal === "" && queryVal === "" && patternVal === "" ? usableTitle : "")
  return {
    kind,
    ...(target === "" ? {} : { target }),
    name: kind,
    ...(description === "" ? {} : { description }),
    ...(pathVal === "" ? {} : { path: pathVal }),
    ...(urlVal === "" ? {} : { url: urlVal }),
    ...(queryVal === "" ? {} : { query: queryVal }),
    ...(patternVal === "" ? {} : { pattern: patternVal }),
  }
}

// Card operands follow OpenCode v2.4.6 ToolRegistry. Unknown reported names stay generic.
export const nativeToolInput = (
  name: string | undefined,
  data: AcpJsonObject,
  facts: ForeignToolFacts,
  observationTool: string,
  promoteDiffObservation = false,
  dialect: WireDialect = standardDialect,
  diffs: readonly AcpJson[] = [],
): { name: string; input: AcpJsonObject } => {
  const options = facts.options ?? {}
  const adapted: AcpJsonObject = {}
  const copy = (key: string, value: AcpJson | undefined): void => {
    if (value !== undefined) adapted[key] = value
  }
  const resolvedRole =
    facts.toolRole ??
    (name === undefined ? undefined : (dialect.toolRole?.(name) ?? standardDialect.toolRole?.(name)))
  const effective = resolvedRole ?? name ?? kindCandidate(data.kind)
  if (effective === "shell") {
    if (facts.command !== undefined) {
      adapted.command = sanitizeUrlsInText(facts.command)
      const workdir = facts.workdir ?? (typeof data.cwd === "string" ? data.cwd : undefined)
      copy("workdir", workdir === undefined ? undefined : sanitizeUrlsInText(workdir))
      const metaTimeout = asNumber(data.timeoutMs)
      copy("timeout", options.timeout ?? (metaTimeout !== undefined && Number.isSafeInteger(metaTimeout) && metaTimeout >= 0 ? metaTimeout : undefined))
      copy("background", options.background)
      return { name: "shell", input: adapted }
    }
  }
  if (effective === "read") {
    if (facts.path !== undefined) {
      adapted.path = sanitizeUrlsInText(facts.path)
      copy("offset", facts.line?.offset)
      copy("limit", facts.line?.limit ?? options.limit)
      return { name: "read", input: adapted }
    }
  }
  if (effective === "list") {
    if (facts.path !== undefined) {
      return { name: "list", input: { path: sanitizeUrlsInText(facts.path) } }
    }
  }
  if (effective === "edit") {
    if (options.patchText !== undefined) return { name: "patch", input: { patchText: sanitizeUrlsInText(options.patchText) } }
    if (!promoteDiffObservation && facts.path !== undefined && options.oldString !== undefined && options.newString !== undefined) {
      Object.assign(adapted, {
        path: sanitizeUrlsInText(facts.path),
        oldString: sanitizeUrlsInText(options.oldString),
        newString: sanitizeUrlsInText(options.newString),
      })
      copy("replaceAll", options.replaceAll)
      return { name: "edit", input: adapted }
    }
    // ACP edit covers both replacement and single-file creation (`oldText: null | undefined`).
    if (!promoteDiffObservation && facts.path !== undefined && options.content !== undefined) {
      return { name: "write", input: { path: sanitizeUrlsInText(facts.path), content: sanitizeUrlsInText(options.content) } }
    }
  }
  if (effective === "write" && facts.path !== undefined && options.content !== undefined) {
    return { name: "write", input: { path: sanitizeUrlsInText(facts.path), content: sanitizeUrlsInText(options.content) } }
  }
  if (effective === "patch") {
    const patchText = options.patchText ?? (typeof data.rawInput === "string" ? data.rawInput : undefined)
    if (patchText !== undefined) return { name: "patch", input: { patchText: sanitizeUrlsInText(patchText) } }
  }
  if ((effective === "grep" || effective === "glob") && facts.pattern !== undefined) {
    adapted.pattern = sanitizeUrlsInText(facts.pattern)
    copy("path", facts.path === undefined ? undefined : sanitizeUrlsInText(facts.path))
    for (const key of effective === "grep" ? ["include", "literal", "caseSensitive", "limit"] as const : ["hidden", "limit"] as const) {
      const val = options[key]
      copy(key, typeof val === "string" ? sanitizeUrlsInText(val) : val)
    }
    return { name: effective, input: adapted }
  }
  if (resolvedRole === "websearch") {
    if (facts.url !== undefined) return { name: "webfetch", input: { url: sanitizeUrl(facts.url), format: "markdown" } }
    if (facts.query !== undefined) return { name: "websearch", input: { query: sanitizeUrlsInText(facts.query) } }
  }
  if (resolvedRole === "webfetch") {
    if (facts.url !== undefined) return { name: "webfetch", input: { url: sanitizeUrl(facts.url), format: "markdown" } }
    if (facts.query !== undefined) return { name: "websearch", input: { query: sanitizeUrlsInText(facts.query) } }
  }
  if (effective === "skill") {
    const id = options.id ?? options.skill
    if (id !== undefined) return { name: "skill", input: { id: sanitizeUrlsInText(id) } }
  }
  if (effective === "subagent") {
    const description = subagentCardDescription({ name, title: data.title, rawInput: data.rawInput, facts })
    if (description !== undefined) adapted.description = description
    const dialectDetail = name === undefined ? undefined : dialect.subagentCardOperands?.(name)
    const detail = dialectDetail ?? (facts.toolRole === "subagent" ? "full" : "background-only")
    if (detail === "full") {
      copy("agent", options.subagentType === undefined ? undefined : sanitizeUrlsInText(options.subagentType))
      copy("prompt", options.prompt === undefined ? undefined : sanitizeUrlsInText(options.prompt))
      copy("model", options.model === undefined ? undefined : sanitizeUrlsInText(options.model))
      copy("background", options.background)
    } else if (detail === "background-only") {
      copy("background", options.background)
    }
    return { name: "subagent", input: adapted }
  }
  return { name: observationTool, input: genericObservationInput(name, data, facts, diffs) }
}
