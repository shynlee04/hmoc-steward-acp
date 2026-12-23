import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"

export const CANONICAL_PUBLIC_REPO_BLOB_BASE =
  "https://github.com/shynlee04/hmoc-steward-acp/blob/main/"

export const MANDATORY_WORKFLOW_SUPPORT_FRAGMENTS = [
  "quick-troubleshooting",
  "google-ai-ultra-vs-antigravity",
  "diagnostics-and-doctor",
] as const

export const REQUIRED_SKILL_SUPPORT_URLS = [
  `${CANONICAL_PUBLIC_REPO_BLOB_BASE}docs/support.md#google-ai-ultra-vs-antigravity`,
  `${CANONICAL_PUBLIC_REPO_BLOB_BASE}docs/support.md#quick-troubleshooting`,
  `${CANONICAL_PUBLIC_REPO_BLOB_BASE}docs/support.md#diagnostics-and-doctor`,
] as const

export const T62_LEASED_DOC_FILES = [
  "README.md",
  "docs/README.vi.md",
  "docs/quickstart.md",
  "docs/quickstart.vi.md",
  "docs/operations.md",
  "docs/operations.vi.md",
  "docs/support.md",
  "docs/support.vi.md",
  "skills/hmoc-steward-acp-onboarding/SKILL.md",
] as const

export const REQUIRED_PRIMARY_DOC_URLS = [
  "https://opencode.ai/docs/providers/#google",
  "https://ai.google.dev/gemini-api/terms#unpaid-services",
  "https://github.com/google-antigravity/antigravity-cli",
  "https://github.com/google-antigravity/antigravity-cli/blob/main/README.md",
  "https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#terms-of-service--data-use",
  "https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#legal--privacy-links",
  "https://policies.google.com/privacy",
] as const

export const REQUIRED_SKILL_PRIMARY_URLS = [
  "https://opencode.ai/docs/providers/#google",
  "https://github.com/google-antigravity/antigravity-cli/blob/main/README.md",
  "https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#terms-of-service--data-use",
  "https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#legal--privacy-links",
] as const

export interface WorkflowSupportFragment {
  readonly workflowFile: string
  readonly pathSuffix: string
  readonly fragment: string
}

export interface DocsAnchorAuditResult {
  readonly workflowFragments: readonly WorkflowSupportFragment[]
  readonly supportSlugs: ReadonlySet<string>
  readonly supportViSlugs: ReadonlySet<string>
  readonly violations: readonly string[]
}

const stripFencedCodeBlocks = (markdown: string): string => {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n")
  const out: string[] = []
  let fenceChar: "`" | "~" | null = null
  let fenceLen = 0
  for (const line of lines) {
    const trimmed = line.trimStart()
    const match = /^(`{3,}|~{3,})/.exec(trimmed)
    if (match !== null) {
      const marker = match[1]!
      const ch = marker[0] === "~" ? "~" : "`"
      if (fenceChar === null) {
        fenceChar = ch
        fenceLen = marker.length
        out.push("")
        continue
      }
      if (fenceChar === ch && marker.length >= fenceLen && /^(`+|~+)\s*$/.test(trimmed)) {
        fenceChar = null
        fenceLen = 0
        out.push("")
        continue
      }
    }
    out.push(fenceChar === null ? line : "")
  }
  return out.join("\n")
}

// Mirrors github-slugger text normalization for ATX headings without collapsing intentional hyphens.
export const githubHeadingSlug = (rawHeading: string): string => {
  const plain = rawHeading
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*~]+/g, "")
    .trim()
    .toLowerCase()
  return plain
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
    .replace(/ /g, "-")
}

export const extractGitHubHeadingSlugs = (markdown: string): ReadonlySet<string> => {
  const slugs = new Set<string>()
  const counts = new Map<string, number>()
  const stripped = stripFencedCodeBlocks(markdown)
  for (const rawLine of stripped.split("\n")) {
    const match = /^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(rawLine.trimEnd())
    if (match === null) continue
    const base = githubHeadingSlug(match[1]!)
    if (base === "") continue
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    slugs.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return slugs
}

export const extractWorkflowSupportFragmentsFromText = (
  workflowFile: string,
  content: string,
): readonly WorkflowSupportFragment[] => {
  const found: WorkflowSupportFragment[] = []
  // Capture full path suffix and fragment up to delimiters so malformed `/extra` suffixes and empty `#` are never truncated or skipped.
  const fragmentRe = /support\.md([^#\s"'`)>\],]*)#([^\s"'`)>\],]*)/g
  let match: RegExpExecArray | null
  while ((match = fragmentRe.exec(content)) !== null) {
    found.push({
      workflowFile,
      pathSuffix: match[1] ?? "",
      fragment: match[2] ?? "",
    })
  }
  return found
}

export const extractWorkflowSupportFragments = (repoRoot: string): readonly WorkflowSupportFragment[] => {
  const workflowsDir = join(repoRoot, ".github", "workflows")
  if (!existsSync(workflowsDir)) return []
  const files = readdirSync(workflowsDir)
    .filter((entry) => entry.endsWith(".yml") || entry.endsWith(".yaml"))
    .sort()
  const found: WorkflowSupportFragment[] = []
  for (const file of files) {
    const content = readFileSync(join(workflowsDir, file), "utf8")
    found.push(...extractWorkflowSupportFragmentsFromText(`.github/workflows/${file}`, content))
  }
  return found
}

const UNSUPPORTED_CLAIM_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "invented fixed sunset date 2027-01-09", re: /\b2027-01-09\b/ },
  { label: "invented 30-day pilot duration", re: /\b30-day\s+pilot\b|thử nghiệm\s+30\s+ngày/i },
  { label: "invented post-Jan-2027 continuity claim", re: /post-Jan(?:uary)?-?2027|sau tháng\s*1\/2027/i },
  { label: "blanket paid/private terms claim", re: /Paid\/private terms|private terms across all tiers|điều khoản trả phí\/riêng tư cho mọi gói/i },
  { label: "unsubstantiated fixed Antigravity model catalog", re: /Claude 5\.5|Gemini 4 Argon|Nano Banana 2/i },
  { label: "unsubstantiated fixed 6-model guarantee", re: /\b6 Gemini model IDs only\b|chỉ 6 ID model Gemini/i },
  { label: "unsubstantiated quota priority claim", re: /primary weekly quota|ưu tiên hạn mức tuần/i },
  { label: "blanket tier guarantee", re: /Pro,\s*Plus,\s*Enterprise,\s*and Ultra/i },
]

const INTERNAL_JARGON_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "ADR reference", re: /\bADR-\d+/ },
  { label: "ticket reference", re: /\bACP-V2-\d+/ },
  { label: "requirement ID", re: /\bREQ-[A-Z]+-\d+/ },
  { label: "coding standard rule", re: /\bCS-(?:ARCH|SEAM|TYPE|SEC|TEST|REF|DBG)-\d+/ },
  { label: "internal decision reference", re: /\bOwner Decision [A-Z0-9]+|\bDecision \d+/ },
]

const NONEXISTENT_PROVIDER_DOC_LIST_RE =
  /check OpenCode's docs for the current list|xem tài liệu OpenCode để biết danh sách hiện tại/i

const DISALLOWED_ANTIGRAVITY_DOMAIN_RE = /antigravity\s*(?:\.|\[\.\])\s*google/i

const extractMarkdownLinkTargets = (markdown: string): readonly string[] => {
  const out: string[] = []
  const stripped = stripFencedCodeBlocks(markdown)
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g
  for (const line of stripped.split("\n")) {
    const withoutCode = line.replace(/`[^`]*`/g, "")
    linkRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = linkRe.exec(withoutCode)) !== null) {
      const target = (match[1] ?? "").trim().split(/\s+/)[0] ?? ""
      if (target !== "") out.push(target)
    }
  }
  return out
}

const validateDocLinks = (
  repoRoot: string,
  relPath: string,
  content: string,
  links: readonly string[],
  supportSlugs: ReadonlySet<string>,
  supportViSlugs: ReadonlySet<string>,
  violations: string[],
): void => {
  const ownSlugs =
    relPath === "docs/support.md"
      ? supportSlugs
      : relPath === "docs/support.vi.md"
        ? supportViSlugs
        : extractGitHubHeadingSlugs(content)

  for (const target of links) {
    if (target.startsWith("#")) {
      const fragment = target.slice(1)
      if (fragment === "") {
        violations.push(`${relPath} has an empty same-page fragment link (#)`)
      } else if (!ownSlugs.has(fragment)) {
        violations.push(`${relPath} links to same-page fragment #${fragment}, which does not resolve`)
      }
      continue
    }

    if (target.startsWith("https://") || target.startsWith("http://") || target.startsWith("mailto:")) {
      if (!target.startsWith(CANONICAL_PUBLIC_REPO_BLOB_BASE)) continue
      const rest = target.slice(CANONICAL_PUBLIC_REPO_BLOB_BASE.length)
      const hashIdx = rest.indexOf("#")
      const pathPart = hashIdx === -1 ? rest : rest.slice(0, hashIdx)
      const fragment = hashIdx === -1 ? undefined : rest.slice(hashIdx + 1)
      if (!pathPart.startsWith("docs/support.md") && !pathPart.startsWith("docs/support.vi.md")) continue
      if (pathPart !== "docs/support.md" && pathPart !== "docs/support.vi.md") {
        violations.push(`${relPath} has malformed canonical support path ${pathPart} in ${target}`)
        continue
      }
      if (fragment !== undefined) {
        const targetSlugs = pathPart === "docs/support.md" ? supportSlugs : supportViSlugs
        if (fragment === "") {
          violations.push(`${relPath} has an empty fragment in canonical link ${target}`)
        } else if (!targetSlugs.has(fragment)) {
          violations.push(`${relPath} links to canonical ${pathPart}#${fragment}, which does not resolve`)
        }
      }
      continue
    }

    if (relPath === "skills/hmoc-steward-acp-onboarding/SKILL.md") {
      violations.push(`${relPath} must use absolute canonical URLs instead of relative link ${target}`)
      continue
    }

    const hashIdx = target.indexOf("#")
    if (hashIdx === -1) continue
    const pathPart = target.slice(0, hashIdx)
    const fragment = target.slice(hashIdx + 1)
    if (pathPart === "") continue
    const resolvedAbs = resolve(dirname(join(repoRoot, relPath)), pathPart)
    const resolvedRel = relative(repoRoot, resolvedAbs).replaceAll("\\", "/")
    if (resolvedRel === "docs/support.md" || resolvedRel === "docs/support.vi.md") {
      const targetSlugs = resolvedRel === "docs/support.md" ? supportSlugs : supportViSlugs
      if (fragment === "") {
        violations.push(`${relPath} links to ${resolvedRel}# with an empty fragment`)
      } else if (!targetSlugs.has(fragment)) {
        violations.push(`${relPath} links to ${resolvedRel}#${fragment}, which does not resolve`)
      }
    }
  }
}

export const auditT62DocsAndAnchors = (repoRoot: string): DocsAnchorAuditResult => {
  const violations: string[] = []
  const supportMd = readFileSync(join(repoRoot, "docs", "support.md"), "utf8")
  const supportViMd = readFileSync(join(repoRoot, "docs", "support.vi.md"), "utf8")
  const supportSlugs = extractGitHubHeadingSlugs(supportMd)
  const supportViSlugs = extractGitHubHeadingSlugs(supportViMd)
  const workflowFragments = extractWorkflowSupportFragments(repoRoot)

  if (workflowFragments.length === 0) {
    violations.push("No support.md#<fragment> references were extracted from .github/workflows/")
  }
  const seenWorkflowFragments = new Set(
    workflowFragments.filter((entry) => entry.pathSuffix === "").map((entry) => entry.fragment),
  )
  for (const required of MANDATORY_WORKFLOW_SUPPORT_FRAGMENTS) {
    if (!seenWorkflowFragments.has(required)) {
      violations.push(`Mandatory triage workflow fragment missing from .github/workflows/: support.md#${required}`)
    }
  }
  for (const entry of workflowFragments) {
    if (entry.pathSuffix !== "") {
      violations.push(`${entry.workflowFile} has malformed support.md path suffix "${entry.pathSuffix}"`)
    } else if (entry.fragment === "") {
      violations.push(`${entry.workflowFile} references docs/support.md# with an empty fragment`)
    } else if (!supportSlugs.has(entry.fragment)) {
      violations.push(
        `${entry.workflowFile} references docs/support.md#${entry.fragment}, which does not match any GitHub heading slug in docs/support.md`,
      )
    }
  }

  for (const requiredViSlug of ["khắc-phục-sự-cố-nhanh", "chẩn-đoán-và-doctor", "google-ai-ultra-và-antigravity"]) {
    if (!supportViSlugs.has(requiredViSlug)) {
      violations.push(`docs/support.vi.md missing localized heading slug #${requiredViSlug}`)
    }
  }

  const linksByFile = new Map<string, readonly string[]>()
  for (const relPath of T62_LEASED_DOC_FILES) {
    const content = readFileSync(join(repoRoot, relPath), "utf8")
    const links = extractMarkdownLinkTargets(content)
    linksByFile.set(relPath, links)
    if (!content.includes("google-ai-plan")) {
      violations.push(`${relPath} must mention native OpenCode google-ai-plan`)
    }
    if (!content.includes("antigravity/*")) {
      violations.push(`${relPath} must mention Steward antigravity/*`)
    }
    for (const check of UNSUPPORTED_CLAIM_PATTERNS) {
      if (check.re.test(content)) {
        violations.push(`${relPath} contains unsupported claim (${check.label})`)
      }
    }
    for (const check of INTERNAL_JARGON_PATTERNS) {
      if (check.re.test(content)) {
        violations.push(`${relPath} contains internal jargon (${check.label})`)
      }
    }
    validateDocLinks(repoRoot, relPath, content, links, supportSlugs, supportViSlugs, violations)
  }

  for (const enCompanion of ["README.md", "docs/quickstart.md", "docs/operations.md"]) {
    const content = readFileSync(join(repoRoot, enCompanion), "utf8")
    if (!content.includes("support.md#google-ai-ultra-vs-antigravity")) {
      violations.push(`${enCompanion} must link to support.md#google-ai-ultra-vs-antigravity`)
    }
  }
  for (const viCompanion of ["docs/README.vi.md", "docs/quickstart.vi.md", "docs/operations.vi.md"]) {
    const content = readFileSync(join(repoRoot, viCompanion), "utf8")
    if (!content.includes("support.vi.md#google-ai-ultra-và-antigravity")) {
      violations.push(`${viCompanion} must link to support.vi.md#google-ai-ultra-và-antigravity`)
    }
  }

  for (const canonicalSupport of [
    { file: "docs/support.md", content: supportMd, pilotRe: /\bpilot\b/i, unpaidRe: /Unpaid Services Terms/, agyOptOutRe: /opt out/i },
    { file: "docs/support.vi.md", content: supportViMd, pilotRe: /thử nghiệm|pilot/i, unpaidRe: /Unpaid Services Terms/, agyOptOutRe: /tắt|từ chối|opt out/i },
  ]) {
    const fileLinks = new Set(linksByFile.get(canonicalSupport.file) ?? [])
    for (const url of REQUIRED_PRIMARY_DOC_URLS) {
      if (!fileLinks.has(url)) {
        violations.push(`${canonicalSupport.file} missing clickable primary documentation URL ${url}`)
      }
    }
    if (!/`\/models`[^\n]*`\/connect`|`\/connect`[^\n]*`\/models`/.test(canonicalSupport.content)) {
      violations.push(`${canonicalSupport.file} must direct users to /models after /connect for the current google-ai-plan list`)
    }
    if (NONEXISTENT_PROVIDER_DOC_LIST_RE.test(canonicalSupport.content)) {
      violations.push(`${canonicalSupport.file} must not refer users to nonexistent provider-doc model IDs`)
    }
    if (DISALLOWED_ANTIGRAVITY_DOMAIN_RE.test(canonicalSupport.content)) {
      violations.push(`${canonicalSupport.file} must not carry bare or direct antigravity.google references`)
    }
    if (!canonicalSupport.pilotRe.test(canonicalSupport.content)) {
      violations.push(`${canonicalSupport.file} must note google-ai-plan pilot status`)
    }
    if (!canonicalSupport.unpaidRe.test(canonicalSupport.content)) {
      violations.push(`${canonicalSupport.file} must note Google Unpaid Services Terms for google-ai-plan`)
    }
    if (!canonicalSupport.agyOptOutRe.test(canonicalSupport.content)) {
      violations.push(`${canonicalSupport.file} must include the consumer Antigravity CLI Interactions data opt-out caveat`)
    }
    for (const doctorToken of ["hmoc_steward_doctor", "/acp-doctor", "--diagnostics"]) {
      if (!canonicalSupport.content.includes(doctorToken)) {
        violations.push(`${canonicalSupport.file} missing doctor/diagnostics token ${doctorToken}`)
      }
    }
  }

  const skillRel = "skills/hmoc-steward-acp-onboarding/SKILL.md"
  const skillContent = readFileSync(join(repoRoot, skillRel), "utf8")
  const skillLinks = new Set(linksByFile.get(skillRel) ?? [])
  for (const url of [...REQUIRED_SKILL_SUPPORT_URLS, ...REQUIRED_SKILL_PRIMARY_URLS]) {
    if (!skillLinks.has(url)) {
      violations.push(`${skillRel} missing clickable canonical URL ${url}`)
    }
  }
  if (DISALLOWED_ANTIGRAVITY_DOMAIN_RE.test(skillContent)) {
    violations.push(`${skillRel} must not carry bare or direct antigravity.google references`)
  }
  for (const forbidden of ["1.0.125", "2027-01-09", "Unpaid Services"]) {
    if (skillContent.includes(forbidden)) {
      violations.push(`${skillRel} must keep volatile token ${forbidden} out (T61 guard)`)
    }
  }

  return { workflowFragments, supportSlugs, supportViSlugs, violations }
}

export const auditMutatedDocsTree = (
  repoRoot: string,
  mutations: Readonly<Record<string, (content: string) => string>>,
): DocsAnchorAuditResult => {
  const scratch = mkdtempSync(join(tmpdir(), "t62d-audit-neg-"))
  try {
    const filesToCopy: string[] = [...T62_LEASED_DOC_FILES]
    const wfDir = join(repoRoot, ".github", "workflows")
    if (existsSync(wfDir)) {
      for (const file of readdirSync(wfDir)) {
        if (file.endsWith(".yml") || file.endsWith(".yaml")) filesToCopy.push(`.github/workflows/${file}`)
      }
    }
    for (const rel of filesToCopy) {
      const dst = join(scratch, rel)
      mkdirSync(dirname(dst), { recursive: true })
      const original = readFileSync(join(repoRoot, rel), "utf8")
      const mutate = mutations[rel]
      writeFileSync(dst, mutate !== undefined ? mutate(original) : original, "utf8")
    }
    return auditT62DocsAndAnchors(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export const T62_DOCS_NEGATIVE_MUTATIONS = [
  {
    label: "workflow malformed /extra fragment and empty fragment",
    mutations: {
      ".github/workflows/triage-public-issues.yml": (s: string) =>
        s.replace("support.md#quick-troubleshooting", "support.md#quick-troubleshooting/extra")
          .replace("support.md#diagnostics-and-doctor", "support.md#"),
    },
    expectedSubstrings: ["quick-troubleshooting/extra", "empty fragment"],
  },
  {
    label: "same-page broken/suffixed EN and VI support fragments",
    mutations: {
      "docs/support.md": (s: string) => s.replace("(#diagnostics-and-doctor)", "(#diagnostics-and-doctor/extra) [Empty](#)"),
      "docs/support.vi.md": (s: string) => s.replace("(#chẩn-đoán-và-doctor)", "(#chẩn-đoán-và-doctor/extra)"),
    },
    expectedSubstrings: ["#diagnostics-and-doctor/extra", "empty same-page fragment", "#chẩn-đoán-và-doctor/extra"],
  },
  {
    label: "relative skill link and malformed canonical skill anchor",
    mutations: {
      "skills/hmoc-steward-acp-onboarding/SKILL.md": (s: string) =>
        `${s}\n- [Rel](../../docs/support.md#quick-troubleshooting) [Bad](${CANONICAL_PUBLIC_REPO_BLOB_BASE}docs/support.md#diagnostics-and-doctor/extra) [Path](${CANONICAL_PUBLIC_REPO_BLOB_BASE}docs/support.md/extra#quick-troubleshooting)\n`,
    },
    expectedSubstrings: [
      "relative link ../../docs/support.md#quick-troubleshooting",
      "diagnostics-and-doctor/extra",
      "malformed canonical support path docs/support.md/extra",
    ],
  },
] as const
