import type { AcpJson } from "../acp"
import { scrubStderrTail } from "../acp-frames"
import { boundSummary, sanitizeUrlsInText } from "./native-observation-format"

const RESOURCE_SUMMARY_LIMIT = 240
const RESOURCE_INLINE_TEXT_LIMIT = 16_384

// Pure cross-OS POSIX, Windows, file://, and percent-encoded home-dir redaction
// (no os.homedir() / process.platform per CS-SEAM-01).
const FILE_HOME_URI_RE =
  /\bfile:\/\/(?:localhost)?(?:\\|\/|%5[Cc]|%2[Ff])(?:[A-Za-z](?::|%3[Aa])(?:\\|\/|%5[Cc]|%2[Ff]))?(?:[Uu]sers|[Hh]ome|%[57]5sers|%[46]8ome)(?:\\|\/|%5[Cc]|%2[Ff])(?:(?!%2[Ff]|%5[Cc])[^/\\\s"'<>`)\],;])+(?=\\|\/|%5[Cc]|%2[Ff]|$|[\s"'<>`)\],;])/gi
const POSIX_HOME_PATH_RE =
  /(^|[\s"'(`[{:=,;])(?:\/|%2[Ff])(?:[Uu]sers|[Hh]ome|%[57]5sers|%[46]8ome)(?:\/|%2[Ff])(?:(?!%2[Ff])[^/\\\s"'<>`)\],;])+(?=\/|%2[Ff]|$|[\s"'<>`)\],;])/g
const WINDOWS_HOME_PATH_RE =
  /(^|[\s"'(`[{:=,;])[A-Za-z](?::|%3[Aa])(?:\\|\/|%5[Cc]|%2[Ff])(?:Users|%[57]5sers)(?:\\|\/|%5[Cc]|%2[Ff])(?:(?!%2[Ff]|%5[Cc])[^\\/\s"'<>`)\],;])+(?=\\|\/|%5[Cc]|%2[Ff]|$|[\s"'<>`)\],;])/gi

const redactHomeDirs = (text: string): string =>
  text
    .replace(FILE_HOME_URI_RE, "~")
    .replace(POSIX_HOME_PATH_RE, "$1~")
    .replace(WINDOWS_HOME_PATH_RE, "$1~")

const redactResourceText = (value: string): string => {
  const urlClean = sanitizeUrlsInText(value)
  const scrubbed = scrubStderrTail(urlClean).replace(
    /([?&#][^=&#\s]+=)\[REDACTED\](?=[&#\s"'<>`)\]]|$)/g,
    "$1REDACTED",
  )
  return redactHomeDirs(scrubbed)
}

const boundedResourceField = (value: unknown, maxChars = RESOURCE_SUMMARY_LIMIT): string | undefined => {
  if (typeof value !== "string" || value.trim() === "") return undefined
  const bounded = boundSummary(redactResourceText(value), maxChars)
  return bounded === "" ? undefined : bounded
}

const finiteByteSize = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined

const formatByteSize = (bytes: number): string => {
  if (bytes < 1_024) return `${bytes} B`
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`
}

const boundedInlineResourceText = (raw: string): string => {
  const clean = redactResourceText(raw)
  if (clean.length <= RESOURCE_INLINE_TEXT_LIMIT) return clean
  const suffix = "\n… [truncated]"
  return `${clean.slice(0, Math.max(0, RESOURCE_INLINE_TEXT_LIMIT - suffix.length))}${suffix}`
}

const blockText = (block: AcpJson): { readonly text: string; readonly nonText: boolean } | undefined => {
  if (block === null || typeof block !== "object" || Array.isArray(block)) return undefined
  if (block.type === "text" && typeof block.text === "string") return { text: block.text, nonText: false }
  if (block.type === "resource") {
    const name = boundedResourceField(block.name)
    const uri = boundedResourceField(block.uri)
    const description = boundedResourceField(block.description)
    const mime = boundedResourceField(block.mimeType, 80)
    const sizeBytes = finiteByteSize(block.sizeBytes)
    const label = name ?? uri
    const metaParts = [
      ...(mime === undefined || mime === "" ? [] : [mime]),
      ...(sizeBytes === undefined ? [] : [formatByteSize(sizeBytes)]),
    ]
    const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : ""
    const header = label !== undefined ? `[resource ${label}${metaSuffix}]` : `[resource${metaSuffix}]`
    const detailParts = [
      ...(description === undefined ? [] : [description]),
      ...(uri !== undefined && uri !== label ? [uri] : []),
    ]
    const summaryLine = detailParts.length > 0 ? `${header} — ${detailParts.join(" | ")}` : header
    if (typeof block.text === "string" && block.text !== "") {
      return { text: `${summaryLine}\n${boundedInlineResourceText(block.text)}`, nonText: true }
    }
    return { text: summaryLine, nonText: true }
  }
  if (block.type === "image") {
    const mimeVal = boundedResourceField(block.mimeType, 80)
    const mime = mimeVal === undefined ? "" : ` ${mimeVal}`
    const uriVal = boundedResourceField(block.uri)
    const uri = uriVal === undefined ? "" : ` ${uriVal}`
    const bytes = typeof block.dataBytes === "number" ? ` (${block.dataBytes}B)` : ""
    return { text: `[image${mime}${uri}${bytes}]`, nonText: true }
  }
  if (block.type === "audio") {
    const mimeVal = boundedResourceField(block.mimeType, 80)
    const mime = mimeVal === undefined ? "" : ` ${mimeVal}`
    const bytesVal = finiteByteSize(block.dataBytes)
    const bytes = bytesVal === undefined ? "" : ` (${formatByteSize(bytesVal)})`
    return { text: `[audio${mime}${bytes}]`, nonText: true }
  }
  if (block.type === "terminal") {
    const terminalId = boundedResourceField(block.terminalId, 120)
    if (terminalId !== undefined) return { text: `[terminal ${terminalId}]`, nonText: true }
  }
  return undefined
}

// ACP update content replaces earlier content, so the latest reported blocks form the output.
export const reportedTextOutput = (blocks: readonly AcpJson[] | undefined): string => {
  const entries = (blocks ?? []).flatMap((block) => {
    const entry = blockText(block)
    return entry === undefined ? [] : [entry]
  })
  if (entries.length === 0) return ""
  if (entries.every((entry) => !entry.nonText)) return entries.map((entry) => entry.text).join("")
  return entries.map((entry) => entry.text).filter((text) => text !== "").join("\n")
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
    const cleanUri = boundedResourceField(block.uri)
    const cleanName = boundedResourceField(block.name)
    const cleanMime = boundedResourceField(block.mimeType, 80)
    const cleanDesc = boundedResourceField(block.description)
    const sizeBytes = finiteByteSize(block.sizeBytes)
    return {
      type: "resource",
      ...(cleanUri === undefined ? {} : { uri: cleanUri }),
      ...(cleanName === undefined ? {} : { name: cleanName }),
      ...(cleanMime === undefined ? {} : { mimeType: cleanMime }),
      ...(cleanDesc === undefined ? {} : { description: cleanDesc }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(typeof block.text === "string" ? { textChars: block.text.length } : {}),
    }
  }
  if (block.type === "image") {
    const cleanMime = boundedResourceField(block.mimeType, 80)
    const cleanUri = boundedResourceField(block.uri)
    return {
      type: "image",
      ...(cleanMime === undefined ? {} : { mimeType: cleanMime }),
      ...(cleanUri === undefined ? {} : { uri: cleanUri }),
      ...(typeof block.dataBytes === "number" ? { dataBytes: block.dataBytes } : {}),
    }
  }
  if (block.type === "audio") {
    const cleanMime = boundedResourceField(block.mimeType, 80)
    const dataBytes = finiteByteSize(block.dataBytes)
    return {
      type: "audio",
      ...(cleanMime === undefined ? {} : { mimeType: cleanMime }),
      ...(dataBytes === undefined ? {} : { dataBytes }),
    }
  }
  if (block.type === "terminal") {
    const cleanTerminalId = boundedResourceField(block.terminalId, 120)
    return { type: "terminal", ...(cleanTerminalId === undefined ? {} : { terminalId: cleanTerminalId }) }
  }
  return {
    ...(typeof block.type === "string" ? { type: block.type } : {}),
    ...(block.type === "text" && typeof block.text === "string" ? { textChars: block.text.length } : {}),
  }
}
