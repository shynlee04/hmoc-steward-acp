// Pure apply_patch / git-diff / unified-diff header extraction for CS-SEC-02.
// Rejects control characters, bare CR, quoted header paths, and ambiguous
// trailing whitespace so GNU `patch` timestamps can never bypass exact-file
// protected anchors (such as `**/.env`).

const CMD_CTRL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F]/u
const PATCH_BEGIN_RE = /^\*\*\* Begin Patch\b/
const PATCH_END_RE = /^\*\*\* End Patch\b/
const PATCH_HEADER_RE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):(.*)$/
const GIT_TRANSFER_RE = /^(?:rename|copy) (?:from|to) (.*)$/
const UNIFIED_PLUS_RE = /^\+\+\+\s+(.*)$/
const UNIFIED_MINUS_RE = /^---\s+(.*)$/
const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

const DIFF_SPACE_TIMESTAMP_PATTERNS: readonly RegExp[] = [
  /[ \t]+\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}|[A-Z]{2,5}))?)?$/i,
  /[ \t]+(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}(?::\d{2})?(?:\s+(?:[A-Z]{2,5}\s+)?\d{4})?$/i,
  /[ \t]+(?:\d{9,13}|\((?:revision|working copy)[^)]*\))$/i,
]

export type PatchPathExtractionResult =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly detail: string }

const hasOuterQuotes = (value: string): boolean => value.startsWith('"') || value.endsWith('"')

const parseDiffGitHeader = (line: string): readonly [string, string] | undefined => {
  const body = line.slice("diff --git ".length)
  if (body.includes('"')) return undefined
  if (body.startsWith("a/") && body.length >= 7 && (body.length - 5) % 2 === 0) {
    const halfLen = (body.length - 5) / 2
    const left = body.slice(2, 2 + halfLen)
    if (body.slice(2 + halfLen, 2 + halfLen + 3) === " b/" && body.slice(2 + halfLen + 3) === left) {
      return left.trim() === "" ? undefined : [left, left]
    }
  }
  if (!body.startsWith("a/")) return undefined
  const rest = body.slice(2)
  const bMatches = [...rest.matchAll(/\s+b\//g)]
  if (bMatches.length !== 1) return undefined
  const sep = bMatches[0]
  if (sep?.index === undefined) return undefined
  const left = rest.slice(0, sep.index).trim()
  const right = rest.slice(sep.index + sep[0].length).trim()
  return left === "" || right === "" ? undefined : [left, right]
}

const stripUnifiedHeaderTimestamp = (
  body: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly detail: string } => {
  const tab = body.indexOf("\t")
  if (tab !== -1) {
    const beforeTab = body.slice(0, tab).trim()
    if (beforeTab === "" || hasOuterQuotes(beforeTab)) {
      return { ok: false, detail: "quoted or empty unified diff header path is unsupported" }
    }
    return { ok: true, value: beforeTab }
  }
  const trimmed = body.trim()
  if (trimmed === "" || hasOuterQuotes(trimmed)) {
    return { ok: false, detail: "quoted or empty unified diff header path is unsupported" }
  }
  let stripped = trimmed
  for (const pattern of DIFF_SPACE_TIMESTAMP_PATTERNS) {
    const next = stripped.replace(pattern, "").trim()
    if (next !== stripped) {
      stripped = next
      break
    }
  }
  if (stripped === "" || hasOuterQuotes(stripped)) {
    return { ok: false, detail: "quoted or empty unified diff header path is unsupported" }
  }
  if (/\s/.test(stripped)) {
    return { ok: false, detail: "unified diff header carries ambiguous whitespace or malformed timestamp" }
  }
  return { ok: true, value: stripped }
}

export const hasPatchHeaders = (text: string): boolean => {
  for (const line of text.split(/\r?\n/)) {
    if (
      PATCH_BEGIN_RE.test(line) ||
      PATCH_HEADER_RE.test(line) ||
      line.startsWith("diff --git ") ||
      GIT_TRANSFER_RE.test(line) ||
      UNIFIED_MINUS_RE.test(line) ||
      UNIFIED_PLUS_RE.test(line)
    ) {
      return true
    }
  }
  return false
}

const isSmuggledUnifiedHeader = (lines: readonly string[], index: number): boolean => {
  const current = lines[index]
  const next = lines[index + 1]
  const after = lines[index + 2]
  return (
    current !== undefined &&
    next !== undefined &&
    after !== undefined &&
    UNIFIED_MINUS_RE.test(current) &&
    UNIFIED_PLUS_RE.test(next) &&
    UNIFIED_HUNK_RE.test(after)
  )
}

export const extractPatchPaths = (patchText: string): PatchPathExtractionResult => {
  if (CMD_CTRL_CHAR_RE.test(patchText)) {
    return { ok: false, detail: "apply_patch patchText contains null or control characters" }
  }
  if (/\r(?!\n)/.test(patchText)) {
    return { ok: false, detail: "apply_patch patchText contains bare carriage return in header" }
  }
  const paths: string[] = []
  const lines = patchText.split(/\r?\n/)
  let inApplyPatch = false
  let activeGitPair: readonly [string, string] | undefined
  let hunkOld = 0
  let hunkNew = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    if (PATCH_BEGIN_RE.test(line)) {
      inApplyPatch = true
      activeGitPair = undefined
      hunkOld = 0
      hunkNew = 0
      continue
    }
    if (PATCH_END_RE.test(line)) {
      inApplyPatch = false
      continue
    }
    const header = PATCH_HEADER_RE.exec(line)
    if (header !== null) {
      const target = (header[1] ?? "").trim()
      if (target === "" || hasOuterQuotes(target)) {
        return { ok: false, detail: "apply_patch header carries empty or quoted path" }
      }
      inApplyPatch = true
      activeGitPair = undefined
      hunkOld = 0
      hunkNew = 0
      paths.push(target)
      continue
    }
    if (inApplyPatch) {
      if (!line.startsWith("diff --git ") && !isSmuggledUnifiedHeader(lines, i)) {
        continue
      }
      inApplyPatch = false
    }

    if (hunkOld > 0 || hunkNew > 0) {
      if (!isSmuggledUnifiedHeader(lines, i)) {
        if (line.startsWith("\\")) continue
        if ((line.startsWith(" ") || line === "") && hunkOld > 0 && hunkNew > 0) {
          hunkOld -= 1
          hunkNew -= 1
          continue
        }
        if (line.startsWith("-") && hunkOld > 0) {
          hunkOld -= 1
          continue
        }
        if (line.startsWith("+") && hunkNew > 0) {
          hunkNew -= 1
          continue
        }
      }
      hunkOld = 0
      hunkNew = 0
    }

    const hunk = UNIFIED_HUNK_RE.exec(line)
    if (hunk !== null) {
      hunkOld = hunk[2] === undefined ? 1 : Number(hunk[2])
      hunkNew = hunk[4] === undefined ? 1 : Number(hunk[4])
      continue
    }
    if (line.startsWith("diff --git ")) {
      const pair = parseDiffGitHeader(line)
      if (pair === undefined) return { ok: false, detail: "malformed or quoted diff --git header" }
      activeGitPair = pair
      paths.push(pair[0], pair[1])
      continue
    }
    const transfer = GIT_TRANSFER_RE.exec(line)
    if (transfer !== null) {
      const target = (transfer[1] ?? "").trim()
      if (target === "" || hasOuterQuotes(target)) {
        return { ok: false, detail: "git rename/copy header carries empty or quoted path" }
      }
      paths.push(target)
      continue
    }
    const unified = UNIFIED_MINUS_RE.exec(line) ?? UNIFIED_PLUS_RE.exec(line)
    if (unified !== null) {
      const isMinus = line.startsWith("---")
      const prefix = isMinus ? "a/" : "b/"
      const rawBody = unified[1] ?? ""
      if (activeGitPair !== undefined) {
        const expected = isMinus ? activeGitPair[0] : activeGitPair[1]
        const trimmed = rawBody.trim()
        if (trimmed === "/dev/null") continue
        if (trimmed === `${prefix}${expected}` || trimmed === expected) {
          paths.push(expected)
          continue
        }
      }
      const parsed = stripUnifiedHeaderTimestamp(rawBody)
      if (!parsed.ok) return parsed
      if (parsed.value === "/dev/null") continue
      const target = parsed.value.startsWith(prefix) ? parsed.value.slice(2) : parsed.value
      if (target === "") return { ok: false, detail: `unified diff ${line.slice(0, 3)} header carries empty path` }
      paths.push(target)
    }
  }
  return { ok: true, paths: [...new Set(paths)] }
}
