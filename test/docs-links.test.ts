import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { type ParseError, parse as parseJsonc } from "jsonc-parser"
import {
  FORBIDDEN_PUBLIC_REPO_RE,
  PUBLIC_REPO_REQUIRED_DOCS,
  PUBLIC_REPO_REQUIRED_GITHUB,
  PUBLIC_REPO_REQUIRED_GUI,
  PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES,
  PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL,
  PUBLIC_REPO_REQUIRED_ROOT,
  PUBLIC_REPO_REQUIRED_SCRIPTS,
  PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR,
  PUBLIC_REPO_REQUIRED_WORKFLOWS,
} from "./support/public-manifest-contract"
import { parseSetupOptions } from "../src/project-options"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))

const PKG = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
  name: string
  version: string
}
const INSTALL_SPEC = "git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git"

const GUIDE_PAIRS = [
  {
    en: "docs/quickstart.md",
    vi: "docs/quickstart.vi.md",
    requiredTokens: [
      INSTALL_SPEC,
      "npm view hmoc-steward-acp version",
      "agy_acp_server.par",
      "opencode/big-pickle",
      "`devin`",
      "`antigravity`",
      "`claude-acp`",
      "`cursor`",
      "`github-copilot-acp`",
      "nd-delegate",
      "HMOC_STEWARD_STARTUP_DISCOVERY",
      "subagent",
      "devin-delegate",
    ],
  },
  {
    en: "docs/operations.md",
    vi: "docs/operations.vi.md",
    requiredTokens: [
      "subagent",
      "devin-delegate",
      "antigravity-delegate",
      "claude-acp-delegate",
      "cursor-delegate",
      "github-copilot-delegate",
      "session/cancel",
      "session/load",
      "HMOC_STEWARD_STARTUP_DISCOVERY",
      "Foreign-default route",
      "harnesses.antigravity.bin",
      "/acp-harnesses",
    ],
  },
  {
    en: "docs/support.md",
    vi: "docs/support.vi.md",
    requiredTokens: [
      "devin auth login",
      "authenticate",
      "session/cancel",
      "session/load",
      "agy_acp_server.par",
      "provider-collision",
      "/acp-harnesses",
    ],
  },
  {
    en: "docs/agent-install.md",
    vi: "docs/agent-install.vi.md",
    requiredTokens: [
      INSTALL_SPEC,
      "npx hmoc-steward-acp",
      "node bin/hmoc-steward-acp.mjs",
      "--check",
      "--project",
      "--force",
      "/acp-harnesses",
      "opencode/big-pickle",
    ],
  },
] as const

const ENGLISH_CANONICAL_DOCS = [
  "README.md",
  "SECURITY.md",
  "docs/quickstart.md",
  "docs/operations.md",
  "docs/support.md",
  "docs/agent-install.md",
  "skills/hmoc-steward-acp-onboarding/SKILL.md",
  "skills/hmoc-steward-acp-onboarding/SECURITY.md",
] as const

interface VietnameseDocSpec {
  readonly file: string
  readonly canonical: string
  readonly canonicalLink: string
  readonly readmeLink: string
}

const VIETNAMESE_DOCS: readonly VietnameseDocSpec[] = [
  {
    file: "docs/README.vi.md",
    canonical: "README.md",
    canonicalLink: "../README.md",
    readmeLink: "./docs/README.vi.md",
  },
  {
    file: "docs/quickstart.vi.md",
    canonical: "docs/quickstart.md",
    canonicalLink: "./quickstart.md",
    readmeLink: "./docs/quickstart.vi.md",
  },
  {
    file: "docs/operations.vi.md",
    canonical: "docs/operations.md",
    canonicalLink: "./operations.md",
    readmeLink: "./docs/operations.vi.md",
  },
  {
    file: "docs/support.vi.md",
    canonical: "docs/support.md",
    canonicalLink: "./support.md",
    readmeLink: "./docs/support.vi.md",
  },
  {
    file: "docs/agent-install.vi.md",
    canonical: "docs/agent-install.md",
    canonicalLink: "./agent-install.md",
    readmeLink: "./docs/agent-install.vi.md",
  },
] as const

const ALL_DOC_FILES = [
  "README.md",
  "SECURITY.md",
  "docs/README.vi.md",
  "docs/quickstart.md",
  "docs/quickstart.vi.md",
  "docs/operations.md",
  "docs/operations.vi.md",
  "docs/support.md",
  "docs/support.vi.md",
  "docs/agent-install.md",
  "docs/agent-install.vi.md",
  "skills/hmoc-steward-acp-onboarding/SKILL.md",
  "skills/hmoc-steward-acp-onboarding/SECURITY.md",
] as const

const ALL_SHIPPED_DOCS = [...ALL_DOC_FILES, "CHANGELOG.md"] as const

const VERIFIED_PROMO_AND_SOCIAL_URLS = [
  "https://ko-fi.com/shynlee04",
  "https://buymeacoffee.com/shynlee04l",
  "https://freebuff.com/?ref=ref-6c980d54-a29a-4270-a160-35f13e62a2ff",
  "https://z.ai/subscribe?ic=LTWUT4H2RS",
  "https://www.youtube.com/@Elecosys",
  "https://youtu.be/tgTFweV7bLo",
  "https://hivemind-portal.vercel.app/vi",
] as const

const VIETNAMESE_DIACRITICS_RE =
  /[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵÀÁẢÃẠẰẮẲẴẶẦẤẨẪẬÈÉẺẼẸỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌỒỐỔỖỘỜỚỞỠỢÙÚỦŨỤỪỨỬỮỰỲÝỶỸỴ\u0300-\u0323]/u

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split("\n")
  const out: string[] = []
  let fenceChar: "`" | "~" | null = null
  let fenceLen = 0

  for (const line of lines) {
    const trimmed = line.trimStart()
    const match = /^(`{3,}|~{3,})/.exec(trimmed)
    if (match) {
      const marker = match[1]!
      const ch = marker[0] as "`" | "~"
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

function stripInlineCode(line: string): string {
  return line.replace(/`[^`]*`/g, "")
}

function extractHeadings(markdown: string): { h1: string[]; h2: string[] } {
  const stripped = stripFencedCodeBlocks(markdown)
  const h1: string[] = []
  const h2: string[] = []
  for (const rawLine of stripped.split("\n")) {
    const line = rawLine.trimEnd()
    if (line.startsWith("# ")) {
      h1.push(line.slice(2).trim())
    } else if (line.startsWith("## ")) {
      h2.push(line.slice(3).trim())
    }
  }
  return { h1, h2 }
}

interface MarkdownLink {
  readonly sourceFile: string
  readonly line: number
  readonly label: string
  readonly target: string
}

function extractMarkdownLinks(sourceFile: string, markdown: string): MarkdownLink[] {
  const stripped = stripFencedCodeBlocks(markdown)
  const links: MarkdownLink[] = []
  const lines = stripped.split("\n")
  const linkRe = /!?\[([^\]]*)\]\(([^)]+)\)/g

  for (let i = 0; i < lines.length; i++) {
    const lineWithoutCode = stripInlineCode(lines[i]!)
    linkRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = linkRe.exec(lineWithoutCode)) !== null) {
      const label = match[1] ?? ""
      const rawTarget = (match[2] ?? "").trim()
      const target = rawTarget.split(/\s+/)[0] ?? ""
      if (target.length > 0) {
        links.push({
          sourceFile,
          line: i + 1,
          label,
          target,
        })
      }
    }
  }
  return links
}

// The full-source public repository keep set (public-source-manifest-v3):
// exact allowlisted root files, docs/, scripts/, .github/ (FUNDING.yml,
// workflows/{ci,triage-public-issues}.yml, and ISSUE_TEMPLATE/*.yml),
// skills/hmoc-steward-acp-onboarding/SKILL.md, and bin/ + src/ + test/
// subtrees excluding AGENTS.md, GLOSSARY.md, and .DS_Store.
function isKeptInPublicRepo(relPath: string): boolean {
  if (FORBIDDEN_PUBLIC_REPO_RE.test(relPath)) return false
  if (PUBLIC_REPO_REQUIRED_ROOT.get(relPath) === "file") return true
  if (relPath === "bin" || relPath === "src" || relPath === "test" || relPath === "gui") return true
  if (relPath.startsWith("gui/")) return PUBLIC_REPO_REQUIRED_GUI.get(relPath.slice("gui/".length)) === "file"
  if (relPath.startsWith("docs/")) return PUBLIC_REPO_REQUIRED_DOCS.has(relPath.slice(5))
  if (relPath.startsWith("scripts/")) return PUBLIC_REPO_REQUIRED_SCRIPTS.has(relPath.slice(8))
  if (relPath.startsWith(".github/workflows/")) {
    return PUBLIC_REPO_REQUIRED_WORKFLOWS.has(relPath.slice(".github/workflows/".length))
  }
  if (relPath.startsWith(".github/ISSUE_TEMPLATE/")) {
    return PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES.has(relPath.slice(".github/ISSUE_TEMPLATE/".length))
  }
  if (relPath.startsWith(".github/")) {
    return PUBLIC_REPO_REQUIRED_GITHUB.get(relPath.slice(".github/".length)) === "file"
  }
  if (relPath.startsWith("skills/")) {
    const rest = relPath.slice("skills/".length)
    const parts = rest.split("/")
    if (parts.length !== 2) return false
    const [subdir, file] = parts
    return (
      subdir !== undefined &&
      file !== undefined &&
      PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR.get(subdir) === "dir" &&
      PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL.get(file) === "file"
    )
  }
  if (relPath.startsWith("bin/") || relPath.startsWith("src/") || relPath.startsWith("test/")) {
    const base = relPath.split("/").pop() ?? ""
    return base !== "AGENTS.md" && base !== "GLOSSARY.md" && base !== ".DS_Store"
  }
  return false
}

function matchesPackageFilePattern(relPath: string, pattern: string): boolean {
  const cleanPattern = pattern.replace(/^\.\//, "").replace(/\/+$/, "")
  if (cleanPattern === "") return false
  if (cleanPattern.startsWith("**/")) {
    const suffix = cleanPattern.slice(3)
    if (suffix === "") return false
    return (
      relPath === suffix ||
      relPath.endsWith(`/${suffix}`) ||
      relPath.startsWith(`${suffix}/`) ||
      relPath.includes(`/${suffix}/`)
    )
  }
  return relPath === cleanPattern || relPath.startsWith(`${cleanPattern}/`)
}

function parsePackageFilesAllowlist(files: readonly string[]): (relPath: string) => boolean {
  const includes: string[] = []
  const excludes: string[] = []
  for (const entry of files) {
    if (entry.startsWith("!")) {
      excludes.push(entry.slice(1))
    } else {
      includes.push(entry)
    }
  }
  return (relPath: string) => {
    const cleanRel = relPath.replace(/^\.\//, "").replace(/\/+$/, "")
    if (cleanRel === "package.json") return true
    if (!includes.some((pattern) => matchesPackageFilePattern(cleanRel, pattern))) return false
    return !excludes.some((pattern) => matchesPackageFilePattern(cleanRel, pattern))
  }
}

function changelogReleaseSection(changelog: string, version: string): string {
  const heading = `## ${version}`
  const start = changelog.indexOf(heading)
  if (start === -1) return ""
  const afterStart = changelog.slice(start)
  const nextRelease = afterStart.slice(heading.length).search(/^## \d+\.\d+\.\d+/m)
  return nextRelease === -1 ? afterStart : afterStart.slice(0, nextRelease + heading.length)
}

describe("REL-04 essential user documentation language policy", () => {
  test("docs-english-canonical-no-vietnamese: English canonical docs carry no Vietnamese diacritics or language-switch labels", () => {
    const hits: string[] = []
    for (const relDocPath of ENGLISH_CANONICAL_DOCS) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      content.split("\n").forEach((line, index) => {
        if (VIETNAMESE_DIACRITICS_RE.test(line)) {
          hits.push(`${relDocPath}:${index + 1}: ${line.trim()}`)
        }
      })
    }
    expect(hits).toEqual([])
  })

  test("docs-vietnamese-aligned-canonical-notice: each Vietnamese guide exists, has 1 H1 and >= 4 H2s, no trailing blank line, aligned canonical notice, and zero stale snapshot text", () => {
    for (const doc of VIETNAMESE_DOCS) {
      const abs = join(REPO_ROOT, doc.file)
      expect(existsSync(abs), `missing Vietnamese guide ${doc.file}`).toBe(true)
      const content = readFileSync(abs, "utf8")
      expect(content.endsWith("\n\n"), `${doc.file} has trailing blank line at EOF`).toBe(false)

      const headings = extractHeadings(content)
      expect(headings.h1.length, `${doc.file} must have exactly 1 H1`).toBe(1)
      expect(headings.h2.length, `${doc.file} must have at least 4 H2 sections`).toBeGreaterThanOrEqual(4)

      const head = content.split("\n").slice(0, 12).join("\n")
      expect(
        head,
        `${doc.file} notice must state that the English document is canonical`,
      ).toContain("is canonical")
      expect(
        head,
        `${doc.file} notice must link the canonical English document`,
      ).toContain(`](${doc.canonicalLink})`)
      expect(content, `${doc.file} must not retain stale 'not kept in sync' notice`).not.toContain("not kept in sync")
      expect(content, `${doc.file} must not retain stale 'bản chụp tĩnh' notice`).not.toContain("bản chụp tĩnh")
    }
  })

  test("docs-readme-bilingual-and-scope-contract: README links all 5 Vietnamese guides, declares non-contribution scope, and preserves verified sponsorship/social links", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8")
    const viReadme = readFileSync(join(REPO_ROOT, "docs/README.vi.md"), "utf8")

    const heroTop = readme.split("\n").slice(0, 30).join("\n")
    expect(heroTop).toContain("./docs/README.vi.md")
    expect(heroTop).toMatch(/English.*Vietnamese|Vietnamese.*English/s)
    expect(readme).toContain("## Vietnamese documentation")

    const viSectionStart = readme.indexOf("## Vietnamese documentation")
    const nextSectionOffset = readme.slice(viSectionStart + 27).search(/^## /m)
    const viSection =
      nextSectionOffset === -1
        ? readme.slice(viSectionStart)
        : readme.slice(viSectionStart, viSectionStart + 27 + nextSectionOffset)
    const viSectionLinks = extractMarkdownLinks("README.md", viSection)
    for (const doc of VIETNAMESE_DOCS) {
      expect(viSection, `README.md ## Vietnamese documentation must link ${doc.file}`).toContain(`](${doc.readmeLink})`)
      const link = viSectionLinks.find((entry) => entry.target === doc.readmeLink)
      expect(link, `README.md ## Vietnamese documentation missing link to ${doc.file}`).toBeDefined()
      expect(
        VIETNAMESE_DIACRITICS_RE.test(link?.label ?? ""),
        `README.md ## Vietnamese documentation link label for ${doc.file} must be English, got: ${link?.label}`,
      ).toBe(false)
    }

    expect(readme).toContain("https://github.com/shynlee04/hmoc-steward-acp")
    expect(readme).toMatch(/not\*?\*?\s+open for external.*contributions/i)
    expect(viReadme).toContain("https://github.com/shynlee04/hmoc-steward-acp")

    for (const url of VERIFIED_PROMO_AND_SOCIAL_URLS) {
      expect(readme, `README.md missing verified URL ${url}`).toContain(url)
      expect(viReadme, `docs/README.vi.md missing verified URL ${url}`).toContain(url)
    }
  })

  test("docs-dev-and-retired-docs-excluded-from-projections: retired docs/vi/README.md and all dev/contributor docs stay outside public and npm projections", () => {
    const pkgRaw = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: string[]
    }
    const pkgFiles = pkgRaw.files ?? []
    const isIncludedInNpm = parsePackageFilesAllowlist(pkgFiles)

    expect(existsSync(join(REPO_ROOT, "docs/vi/README.md")), "retired docs/vi/README.md must be removed").toBe(false)
    expect(
      existsSync(join(REPO_ROOT, "README.vi.md")),
      "a root README.vi.md is auto-included by npm pack regardless of package.json files",
    ).toBe(false)

    for (const excluded of [
      "docs/vi/README.md",
      "PROJECT.md",
      "ROADMAP.md",
      "GLOSSARY.md",
      "GLOSSARY-MAP.md",
      "CONTRIBUTING.md",
      "CODING_STANDARDS.md",
      "STATE.md",
      "STRUCTURE.md",
      "SPEC.md",
      "AGENTS.md",
      "src/AGENTS.md",
      "src/core/GLOSSARY.md",
      "skills/system/run-workflow/SKILL.md",
    ]) {
      expect(pkgFiles, `${excluded} must stay outside package.json files`).not.toContain(excluded)
      expect(
        isIncludedInNpm(excluded),
        `${excluded} must not be uncovered inside package.json files`,
      ).toBe(false)
      expect(PUBLIC_REPO_REQUIRED_ROOT.has(excluded), `${excluded} must stay outside PUBLIC_REPO_REQUIRED_ROOT`).toBe(false)
      expect(isKeptInPublicRepo(excluded), `${excluded} must resolve outside the public repo keep set`).toBe(false)
    }

    for (const negated of [
      "src/opencode/AGENTS.md",
      "src/AGENTS.md",
      "src/core/GLOSSARY.md",
    ]) {
      expect(
        isIncludedInNpm(negated),
        `${negated} must be excluded by package.json files negations`,
      ).toBe(false)
    }
    for (const allowed of ["package.json", "README.md", "src/acp.ts", "src/protocol/canonical.ts"]) {
      expect(
        isIncludedInNpm(allowed),
        `${allowed} must remain admitted by package.json files`,
      ).toBe(true)
    }
  })

  test("docs-shipped-guides-contract: English guides keep shipped tokens, the install spec, onboarding skill, shipped pair files, and the Quickstart privacy notice", () => {
    const pkgRaw = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: string[]
    }
    const pkgFiles = pkgRaw.files ?? []
    const readmeText = readFileSync(join(REPO_ROOT, "README.md"), "utf8")
    const viReadmeText = readFileSync(join(REPO_ROOT, "docs/README.vi.md"), "utf8")

    for (const pair of GUIDE_PAIRS) {
      const enAbs = join(REPO_ROOT, pair.en)
      const viAbs = join(REPO_ROOT, pair.vi)
      expect(existsSync(enAbs), `missing English guide ${pair.en}`).toBe(true)
      expect(existsSync(viAbs), `missing Vietnamese guide ${pair.vi}`).toBe(true)

      const enText = readFileSync(enAbs, "utf8")
      const viText = readFileSync(viAbs, "utf8")

      // No trailing blank line at EOF (must end with a single newline, not \n\n)
      expect(enText.endsWith("\n\n"), `${pair.en} has trailing blank line at EOF`).toBe(false)
      expect(viText.endsWith("\n\n"), `${pair.vi} has trailing blank line at EOF`).toBe(false)

      const enHeadings = extractHeadings(enText)
      expect(enHeadings.h1.length, `${pair.en} must have exactly 1 H1`).toBe(1)
      expect(enHeadings.h2.length, `${pair.en} must have at least 4 H2 sections`).toBeGreaterThanOrEqual(4)

      for (const token of pair.requiredTokens) {
        expect(enText, `${pair.en} missing token ${token}`).toContain(token)
      }

      expect(pkgFiles, `package.json files missing ${pair.en}`).toContain(pair.en)
      expect(pkgFiles, `package.json files missing ${pair.vi}`).toContain(pair.vi)
      expect(isKeptInPublicRepo(pair.en), `public keep set missing ${pair.en}`).toBe(true)
      expect(isKeptInPublicRepo(pair.vi), `public keep set missing ${pair.vi}`).toBe(true)
      expect(readmeText, `README.md must link to ${pair.en}`).toContain(pair.en)
      expect(readmeText, `README.md must link to ${pair.vi}`).toContain(pair.vi)
    }

    const skillPath = "skills/hmoc-steward-acp-onboarding/SKILL.md"
    expect(existsSync(join(REPO_ROOT, skillPath)), `missing onboarding skill ${skillPath}`).toBe(true)
    const skillText = readFileSync(join(REPO_ROOT, skillPath), "utf8")
    expect(skillText.endsWith("\n\n"), `${skillPath} has trailing blank line at EOF`).toBe(false)
    expect(pkgFiles, `package.json files missing ${skillPath}`).toContain(skillPath)
    expect(isKeptInPublicRepo(skillPath), `public keep set missing ${skillPath}`).toBe(true)
    expect(readmeText, `README.md must link to ${skillPath}`).toContain(skillPath)
    expect(viReadmeText, `docs/README.vi.md must link to ${skillPath}`).toContain(skillPath)

    // Explicit BigPickle free-endpoint data privacy notice in Quickstart EN & VI
    const quickstartEn = readFileSync(join(REPO_ROOT, "docs/quickstart.md"), "utf8")
    const quickstartVi = readFileSync(join(REPO_ROOT, "docs/quickstart.vi.md"), "utf8")
    expect(quickstartEn).toContain("opencode/big-pickle")
    expect(quickstartEn.toLowerCase()).toMatch(/privacy|confidential|proprietary/)
    expect(quickstartVi).toContain("opencode/big-pickle")
    expect(quickstartVi.toLowerCase()).toMatch(/bảo mật|nhạy cảm|bí mật|riêng tư/)
  })

  test("docs-relative-links-resolve-zero-dead: user-facing links resolve in both public and npm projections, and zero dev/contributor/stale claims remain", () => {
    const pkgRaw = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: string[]
    }
    const isIncludedInNpm = parsePackageFilesAllowlist(pkgRaw.files ?? [])

    const DEV_AND_STALE_LITERALS = [
      ".planning/",
      ".audit/",
      "CONTRIBUTING.md",
      "PROJECT.md",
      "ROADMAP.md",
      "GLOSSARY.md",
      "GLOSSARY-MAP.md",
      "CODING_STANDARDS.md",
      "STRUCTURE.md",
      "AGENTS.md",
      "docs-only",
      "not an installation channel",
      "not kept in sync",
      "bản chụp tĩnh",
      "unmaintained Vietnamese snapshot",
    ] as const

    const deadLinks: string[] = []
    let totalCheckedLinks = 0

    for (const relDocPath of ALL_SHIPPED_DOCS) {
      const absDocPath = join(REPO_ROOT, relDocPath)
      if (!existsSync(absDocPath)) {
        deadLinks.push(`${relDocPath}: document file does not exist`)
        continue
      }
      const content = readFileSync(absDocPath, "utf8")
      for (const token of DEV_AND_STALE_LITERALS) {
        expect(content, `${relDocPath} must not contain dev/stale reference ${token}`).not.toContain(token)
      }

      const links = extractMarkdownLinks(relDocPath, content)
      for (const link of links) {
        totalCheckedLinks++
        const { target, line } = link

        if (target.startsWith("http://")) {
          deadLinks.push(`${relDocPath}:${line} uses insecure http:// URL (${target})`)
          continue
        }
        if (target.startsWith("https://") || target.startsWith("mailto:")) {
          continue
        }
        if (target.startsWith("file://") || target.startsWith("/")) {
          deadLinks.push(`${relDocPath}:${line} uses non-relative path (${target})`)
          continue
        }

        const hashIdx = target.indexOf("#")
        const pathPart = hashIdx >= 0 ? target.slice(0, hashIdx) : target
        if (pathPart === "") {
          continue
        }

        const resolvedAbs = resolve(dirname(absDocPath), pathPart)
        const resolvedRel = relative(REPO_ROOT, resolvedAbs).replace(/\\/g, "/")

        if (resolvedRel.startsWith("..") || resolvedRel.includes("/../")) {
          deadLinks.push(`${relDocPath}:${line} escapes repository root (${target})`)
          continue
        }
        if (!existsSync(resolvedAbs)) {
          deadLinks.push(`${relDocPath}:${line} points to non-existent file ${resolvedRel} (from ${target})`)
          continue
        }
        if (!isKeptInPublicRepo(resolvedRel)) {
          deadLinks.push(
            `${relDocPath}:${line} points to ${resolvedRel} which is outside the public repository allowlist`,
          )
          continue
        }
        if (!isIncludedInNpm(resolvedRel)) {
          deadLinks.push(
            `${relDocPath}:${line} points to ${resolvedRel} which is excluded from package.json npm projection`,
          )
          continue
        }
      }
    }

    expect(deadLinks).toEqual([])
    expect(totalCheckedLinks).toBeGreaterThan(20)
  })

  test("docs-shipped-surface-names: user docs and active CHANGELOG releases carry zero internal dev jargon and name only shipped tools and providers", () => {
    const FORBIDDEN_TOKENS = [
      "delegate-antigravity",
      "hivemind-children",
      "npx hivemind-steward-oc-devin",
      "plugin add hivemind-steward-oc-devin",
      '["hivemind-steward-oc-devin"]',
      "catalog/<harness>",
      "hivemind-hosted",
      "hosted-cli.md",
      "HostedCreationPolicy",
    ] as const

    const INTERNAL_DEV_JARGON = [
      "ADR-014",
      "ADR-015",
      "ADR-016",
      "ADR-017",
      "ADR-17",
      "ADR-018",
      "ADR-18",
      "ADR-019",
      "ADR-19",
      "ADR-020",
      "ADR-20",
      "ADR-021",
      "ADR-21",
      "ADR-022",
      "ADR-22",
      "ADR-023",
      "ADR-23",
      "ADR-024",
      "ADR-24",
      "ADR-025",
      "ADR-25",
      "ADR-026",
      "ADR-26",
      "DEC-STRAT-",
      "REQ-HM-",
      "REQ-REL-",
      "ACP-V2-",
      "STEWARD_PROVIDER_RPC",
      "SessionOwnershipRegistry",
      "TrajectoryTransitionPlanner",
      "mintFreshTrajectoryPipeline",
      "lastSyncedBarrierID",
      "stewardCompaction",
      "ses_fsub",
      "CS-SEC-03",
      "CS-ARCH-",
      "CS-SEAM-",
      "CS-TYPE-",
      "Wave A",
      "Wave B",
      "Wave C",
      "Wave D",
      "Wave E",
      "Wave F",
    ] as const

    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8")
    const changelog = readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8")
    const changelogCurrent = changelogReleaseSection(changelog, PKG.version)
    expect(changelogCurrent.length, `CHANGELOG.md must contain a ## ${PKG.version} section`).toBeGreaterThan(0)
    const changelog070 = changelogReleaseSection(changelog, "0.7.0")
    expect(changelog070.length, "CHANGELOG.md must contain a ## 0.7.0 section").toBeGreaterThan(0)

    const violations: string[] = []
    for (const relDocPath of ALL_SHIPPED_DOCS) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      for (const token of FORBIDDEN_TOKENS) {
        if (content.includes(token)) {
          violations.push(`${relDocPath} contains forbidden token: ${token}`)
        }
      }
    }
    if (!readme.includes('"plugins": ["-hmoc-steward-acp"]')) {
      violations.push(`README.md missing canonical plugin-id disable selector "plugins": ["-hmoc-steward-acp"]`)
    }
    if (!readme.includes('"-hivemind-steward-oc-devin"')) {
      violations.push(`README.md missing legacy disable alias notice "-hivemind-steward-oc-devin"`)
    }
    if (readme.includes("exit 2 if `devin`/`DEVIN_BIN` is absent")) {
      violations.push("README.md states exit 2 when devin/DEVIN_BIN alone is absent instead of when neither Harness resolves")
    }
    expect(violations).toEqual([])

    for (const relDocPath of ALL_DOC_FILES) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      for (const jargon of INTERNAL_DEV_JARGON) {
        expect(content, `${relDocPath} contains internal dev jargon ${jargon}`).not.toContain(jargon)
      }
    }
    for (const jargon of INTERNAL_DEV_JARGON) {
      expect(changelogCurrent, `CHANGELOG.md ## ${PKG.version} contains internal dev jargon ${jargon}`).not.toContain(jargon)
      expect(changelog070, `CHANGELOG.md ## 0.7.0 contains internal dev jargon ${jargon}`).not.toContain(jargon)
    }

    // Retired hosted guidance is not current user guidance. Release history
    // in CHANGELOG.md is exempt; the shipped user docs must not route users
    // to a removed view command or page.
    // Exclude URL scheme `//` (e.g., https://antigravity.google/...) while
    // still rejecting slash route commands like `/devin` or `/antigravity`.
    const HOSTED_ROUTE_RE = /(?:^|[^A-Za-z0-9_/-])\/(?:devin|antigravity)(?![A-Za-z0-9_-])/
    expect(HOSTED_ROUTE_RE.test("Run `/antigravity` now")).toBe(true)
    expect(HOSTED_ROUTE_RE.test("Run /devin.")).toBe(true)
    expect(HOSTED_ROUTE_RE.test("https://antigravity.google/docs/overview/?tab=cli")).toBe(false)
    for (const relDocPath of ALL_DOC_FILES) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      expect(content, `${relDocPath} still guides a removed hosted view`).not.toMatch(
        /Hosted View|hivemind-hosted|hosted-cli\.md/,
      )
      expect(content, `${relDocPath} still exposes a removed hosted route command`).not.toMatch(
        HOSTED_ROUTE_RE,
      )
    }

    expect(readme, "README.md install commands must name the shipped package").toContain(
      INSTALL_SPEC,
    )
    expect(
      readme,
      "README.md disable directive must use the canonical plugin registration ID",
    ).toContain('"plugins": ["-hmoc-steward-acp"]')
    expect(
      readme,
      "README.md must document the supported legacy disable alias",
    ).toContain('"-hivemind-steward-oc-devin"')
    expect(
      readme,
      "README.md installer exit 2 prerequisite must require at least one Harness, not Devin alone",
    ).not.toContain("exit 2 if `devin`/`DEVIN_BIN` is absent")

    for (const relDocPath of ALL_DOC_FILES) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      for (const retired of ["hivemind-setup", "hivemind-init", "hivemind-remedy"]) {
        expect(content, `${relDocPath} still routes users to retired ${retired}`).not.toContain(retired)
      }
    }

    const RETIRED_USER_SURFACES = [
      "hivemind-settings",
      "hivemind-doctor",
      "hivemind-delegate",
      "delegate-devin",
      "devin-children",
      "devin_session",
      "harness_rank",
      "delegate_approve",
      "permissionPolicy",
      "consent: true",
      "autoApprove",
      "devin-native",
      "antigravity-native",
      "opencode_subagent_wait",
    ] as const
    for (const relDocPath of ALL_DOC_FILES) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      for (const retired of RETIRED_USER_SURFACES) {
        expect(content, `${relDocPath} still teaches the quarantined surface ${retired}`).not.toContain(retired)
      }
    }

    for (const relDocPath of ENGLISH_CANONICAL_DOCS) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      expect(content, `${relDocPath} still advertises the retired child_status capability`).not.toContain("child_status")
    }

    for (const relDocPath of ALL_DOC_FILES) {
      const content = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      for (const claim of [
        "bundled in the package",
        "Worker ships inside the plugin",
        "ships as vendored package data",
        "A fourth delegate Harness",
        "A fifth delegate Harness",
        "ships as a default-off preview lane",
        "ships opt-in",
        "`freebuff_model`",
        "`freebuff_bin`",
        "still reaches opt-in Harnesses",
      ]) {
        expect(content, `${relDocPath} still advertises quarantined Freebuff surface: ${claim}`).not.toContain(claim)
      }
    }

    const crossHarnessPath = join(REPO_ROOT, "docs/agents/cross-harness-permissions.md")
    if (existsSync(crossHarnessPath)) {
      const crossHarness = readFileSync(crossHarnessPath, "utf8")
      expect(crossHarness).toContain("Devin, Antigravity, Claude Agent ACP (`claude-acp`), Cursor (`cursor`), and GitHub Copilot (`github-copilot`)")
      expect(crossHarness).not.toContain("| freebuff |")
    }
    const freebuffRefPath = join(REPO_ROOT, "docs/freebuff/README.md")
    if (existsSync(freebuffRefPath)) {
      const freebuffReference = readFileSync(freebuffRefPath, "utf8")
      expect(freebuffReference).toContain("Freebuff is not registered in the MVP runtime or installer")
      expect(freebuffReference).not.toContain("Authoritative reference index for the `freebuff` native-only Harness")
      expect(freebuffReference).not.toContain('harness: "freebuff"')
      expect(freebuffReference).not.toContain("Before launching the Freebuff ACP bridge")
    }
  })

  test("docs-dynamic-version-parity: build artifacts share package.json version while public docs stay GitHub-first with zero unpublished npm version ads", () => {
    const semverFragment = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?"
    const semverRe = new RegExp(`^${semverFragment}$`)
    expect(PKG.version).toMatch(semverRe)

    const installerSrc = readFileSync(join(REPO_ROOT, "bin/hmoc-steward-acp.mjs"), "utf8")
    expect(installerSrc, "bin/hmoc-steward-acp.mjs must derive VERSION from package.json instead of hardcoding a literal").not.toMatch(
      /^\s*const\s+VERSION\s*=\s*"\d+\.\d+\.\d+/m,
    )
    expect(installerSrc).toContain('../package.json')

    const guiManifestSrc = readFileSync(join(REPO_ROOT, "gui/plugin.toml"), "utf8")
    const guiVersionMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(guiManifestSrc)
    expect(guiVersionMatch, "gui/plugin.toml must define version").not.toBeNull()
    expect(guiVersionMatch?.[1]).toBe(PKG.version)

    const docsRequiringGithubInstall: ReadonlySet<string> = new Set([
      "README.md",
      "docs/README.vi.md",
      "docs/quickstart.md",
      "docs/quickstart.vi.md",
      "docs/agent-install.md",
      "docs/agent-install.vi.md",
      "skills/hmoc-steward-acp-onboarding/SKILL.md",
    ])
    const docsRequiringLiveNpmCheck: ReadonlySet<string> = new Set([
      "README.md",
      "docs/README.vi.md",
      "docs/quickstart.md",
      "docs/quickstart.vi.md",
      "docs/support.md",
      "docs/support.vi.md",
      "docs/agent-install.md",
      "docs/agent-install.vi.md",
      "skills/hmoc-steward-acp-onboarding/SKILL.md",
    ])

    const pinnedNpmRe = new RegExp(`${PKG.name}@(${semverFragment})`, "g")
    const pinnedBranchRe = new RegExp(`--branch v(${semverFragment})`, "g")
    const staticNpmBadgeRe = new RegExp(`https://img\\.shields\\.io/badge/npm-(${semverFragment})-`, "g")
    const staticGhBadgeRe = new RegExp(`https://img\\.shields\\.io/badge/GitHub-v(${semverFragment})-`, "g")
    const docVersionHeaderRe = new RegExp(`(?:Documentation for|Tài liệu cho|phiên bản|aligned with) \`(${semverFragment})\``, "g")

    for (const file of ALL_DOC_FILES) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")

      expect(content, `${file} must not advertise current package version ${PKG.version}`).not.toContain(PKG.version)
      expect(content, `${file} must not contain pinned ${PKG.name}@ spec`).not.toContain(`${PKG.name}@`)
      expect(content, `${file} must not hardcode static img.shields.io/badge/npm- badge`).not.toContain(
        "img.shields.io/badge/npm-",
      )
      expect([...content.matchAll(pinnedNpmRe)], `${file} must not hardcode pinned npm version ${PKG.name}@<ver>`).toEqual([])
      expect([...content.matchAll(pinnedBranchRe)], `${file} must not hardcode --branch v<ver> in live docs`).toEqual([])
      expect([...content.matchAll(staticNpmBadgeRe)], `${file} must not hardcode a static npm version badge`).toEqual([])
      expect([...content.matchAll(staticGhBadgeRe)], `${file} must not hardcode a static GitHub version badge`).toEqual([])
      expect([...content.matchAll(docVersionHeaderRe)], `${file} must not hardcode unpublished release version banners`).toEqual([])

      if (docsRequiringGithubInstall.has(file)) {
        expect(content, `${file} must include GitHub-first clone command`).toContain(INSTALL_SPEC)
      }
      if (docsRequiringLiveNpmCheck.has(file)) {
        expect(content, `${file} must instruct checking live npm version online`).toContain("npm view hmoc-steward-acp version")
      }
    }

    for (const file of ["README.md", "docs/README.vi.md"] as const) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")
      expect(content, `${file} must use live dynamic shields.io/npm/v badge`).toContain(
        "https://img.shields.io/npm/v/hmoc-steward-acp",
      )
    }

    const security = readFileSync(join(REPO_ROOT, "SECURITY.md"), "utf8")
    expect(security, "SECURITY.md must stay version-agnostic on npm publication").not.toMatch(
      new RegExp(`\`${semverFragment}\` is published to npm`),
    )
    expect(security).toContain("without Sigstore provenance attestation")
    expect(security).toContain("verify the currently published npm version online")
  })

  test("L1/L2 entry truthfulness, canonical five-vendor table, and reconciled precedence wording hold across user docs and onboarding skill (EN + VI)", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8")
    const agentInstall = readFileSync(join(REPO_ROOT, "docs/agent-install.md"), "utf8")
    const quickstart = readFileSync(join(REPO_ROOT, "docs/quickstart.md"), "utf8")
    const operations = readFileSync(join(REPO_ROOT, "docs/operations.md"), "utf8")
    const support = readFileSync(join(REPO_ROOT, "docs/support.md"), "utf8")
    const skill = readFileSync(join(REPO_ROOT, "skills/hmoc-steward-acp-onboarding/SKILL.md"), "utf8")
    const readmeVi = readFileSync(join(REPO_ROOT, "docs/README.vi.md"), "utf8")
    const agentInstallVi = readFileSync(join(REPO_ROOT, "docs/agent-install.vi.md"), "utf8")
    const quickstartVi = readFileSync(join(REPO_ROOT, "docs/quickstart.vi.md"), "utf8")
    const operationsVi = readFileSync(join(REPO_ROOT, "docs/operations.vi.md"), "utf8")
    const supportVi = readFileSync(join(REPO_ROOT, "docs/support.vi.md"), "utf8")

    const fencedShellBlocks = (markdown: string): string[] => {
      const blocks: string[] = []
      const re = /^`{3,}(?:bash|sh|powershell)\s*\r?\n([\s\S]*?)^`{3,}\s*$/gm
      let match: RegExpExecArray | null
      while ((match = re.exec(markdown)) !== null) blocks.push(match[1]!)
      return blocks
    }
    const assertMutuallyExclusiveWiringBlocks = (name: string, content: string): void => {
      for (const block of fencedShellBlocks(content)) {
        const lines = block.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"))
        const isGlobalWire = (l: string): boolean =>
          ((l.includes("bin/hmoc-steward-acp.mjs") && l.includes("--spec")) ||
            (l.startsWith("npx hmoc-steward-acp") && !l.includes("--check") && !l.includes("--diagnostics"))) &&
          !l.includes("--project") &&
          !l.includes("--scope project")
        const isProjectWire = (l: string): boolean =>
          ((l.includes("bin/hmoc-steward-acp.mjs") && l.includes("--spec")) ||
            (l.startsWith("npx hmoc-steward-acp") && !l.includes("--check") && !l.includes("--diagnostics"))) &&
          l.includes("--project")
        const hasGlobalWire = lines.some(isGlobalWire)
        const hasProjectWire = lines.some(isProjectWire)
        expect(hasGlobalWire && hasProjectWire, `${name} must not mix global and --project wiring in one fenced block`).toBe(false)
      }
    }

    // L1 EN + VI: separate checkout diagnosis from acquisition, mutually exclusive scopes,
    // scope-preserving --project commands, WSL + offline/incomplete stop-without-rewiring,
    // source checkout vs published tag distinction, disable-selector preservation, and 2 exit-2 causes.
    for (const [name, content] of [
      ["README.md", readme],
      ["docs/agent-install.md", agentInstall],
      ["docs/quickstart.md", quickstart],
      ["skills/hmoc-steward-acp-onboarding/SKILL.md", skill],
      ["docs/README.vi.md", readmeVi],
      ["docs/agent-install.vi.md", agentInstallVi],
      ["docs/quickstart.vi.md", quickstartVi],
    ] as const) {
      assertMutuallyExclusiveWiringBlocks(name, content)
      expect(content, `${name} must include project-scoped --check`).toContain("node bin/hmoc-steward-acp.mjs --check --project")
      expect(content, `${name} must include project-scoped --diagnostics`).toContain("node bin/hmoc-steward-acp.mjs --diagnostics --project")
      expect(content, `${name} must include project-scoped --force`).toContain("--project /path/to/repo --force")
      expect(content, `${name} must include WSL server-environment rule`).toMatch(/WSL/i)
      expect(content, `${name} must include incomplete/offline dist/tui.js stop-without-rewiring rule`).toContain("dist/tui.js")
      expect(content, `${name} must mention resolved .opencode/opencode.jsonc project config`).toContain(".opencode/opencode.jsonc")
      expect(content, `${name} must preserve disable selectors`).toContain('"-hmoc-steward-acp"')
      expect(content, `${name} must preserve legacy disable selector`).toContain('"-hivemind-steward-oc-devin"')
    }
    expect(readme).toContain("proves neither `dist/tui.js` presence nor")
    expect(agentInstall).toContain("$env:LOCALAPPDATA\\hmoc-steward-acp")
    expect(agentInstall).toContain("--spec (Get-Location).Path")
    expect(agentInstallVi).toContain("$env:LOCALAPPDATA\\hmoc-steward-acp")
    expect(agentInstallVi).toContain("--spec (Get-Location).Path")
    expect(quickstart).toContain("OPENCODE_CONFIG_DIR")
    expect(quickstart).toContain("XDG")
    expect(quickstart).toContain("%APPDATA%\\opencode")
    expect(quickstart).not.toContain("or `node bin/hmoc-steward-acp.mjs --diagnostics` for a redacted")
    expect(quickstartVi).toContain("OPENCODE_CONFIG_DIR")
    expect(quickstartVi).toContain("XDG")
    expect(quickstartVi).toContain("%APPDATA%\\opencode")
    expect(quickstartVi).not.toContain("hoặc chạy `node bin/hmoc-steward-acp.mjs --diagnostics` để xem")
    expect(readme).not.toContain('Pass `--force` to `node bin/hmoc-steward-acp.mjs --spec "$(pwd)"` to wire')
    expect(readmeVi).not.toContain('Truyền `--force` cho `node bin/hmoc-steward-acp.mjs --spec "$(pwd)"` để ghi')
    expect(skill).toContain("neither `dist/tui.js` presence nor")
    expect(skill).not.toContain("Conflicting `runtimeVariant`")
    expect(skill).toContain("Invalid explicit override")
    expect(skill).toContain("Missing all five Harnesses")

    // L2 EN + VI: canonical five-vendor table with verified official vendor links, Node >= 22 caveat,
    // separate on-demand runner fallback, and J25 vendor identity verification guidance.
    const officialUrls = [
      "https://docs.devin.ai/cli",
      "https://github.com/google-antigravity/antigravity-cli/blob/main/README.md",
      "https://github.com/agentclientprotocol/claude-agent-acp",
      "https://docs.grok.com/build",
      "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli",
    ] as const
    expect(support).toContain("## Five-vendor prerequisites and official sign-in")
    expect(supportVi).toContain("## Điều kiện tiên quyết và đăng nhập chính thức của năm nhà cung cấp")
    for (const officialUrl of officialUrls) {
      expect(support, `docs/support.md missing official vendor link ${officialUrl}`).toContain(officialUrl)
      expect(supportVi, `docs/support.vi.md missing official vendor link ${officialUrl}`).toContain(officialUrl)
    }
    expect(support).toContain("Node >= 22")
    expect(support).toContain("on-demand only")
    expect(support).toContain("Neither the discovered model catalog nor user-chosen account labels")
    expect(supportVi).toContain("Node >= 22")
    expect(supportVi).toContain("chỉ theo yêu cầu")
    expect(supportVi).toContain("không chứng thực danh tính nhà cung cấp")

    for (const [name, content] of [
      ["README.md", readme],
      ["docs/quickstart.md", quickstart],
      ["docs/operations.md", operations],
      ["skills/hmoc-steward-acp-onboarding/SKILL.md", skill],
    ] as const) {
      expect(content, `${name} must link canonical five-vendor table`).toContain("#five-vendor-prerequisites-and-official-sign-in")
      expect(content, `${name} must reconcile fresh UI edit precedence wording`).toContain(
        "survives per field until the corresponding declarative `opencode.json(c)` option changes",
      )
    }
    const viSupportAnchor = "#điều-kiện-tiên-quyết-và-đăng-nhập-chính-thức-của-năm-nhà-cung-cấp"
    for (const [name, content] of [
      ["docs/README.vi.md", readmeVi],
      ["docs/quickstart.vi.md", quickstartVi],
      ["docs/operations.vi.md", operationsVi],
    ] as const) {
      expect(content, `${name} must link canonical VI five-vendor table`).toContain(viSupportAnchor)
      expect(content, `${name} must reconcile VI fresh UI edit precedence wording`).toContain(
        "cho đến khi tùy chọn khai báo tương ứng trong `opencode.json(c)` thay đổi",
      )
    }
    expect(agentInstallVi).toContain(viSupportAnchor)
  })

  test("docs-one-command-bootstrap-and-easy-configuration: EN + VI docs and onboarding skill lock 1-command bootstrap, --configure, and easy configuration presets/options", () => {
    const installShUrl = "https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh"
    const installPs1Url = "https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1"

    const primaryInstallDocs: readonly string[] = [
      "README.md",
      "docs/README.vi.md",
      "docs/quickstart.md",
      "docs/quickstart.vi.md",
    ]
    for (const file of primaryInstallDocs) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")
      expect(content, `${file} must advertise 1-command install.sh global bootstrap`).toContain(
        `curl -fsSL ${installShUrl} | bash`,
      )
      expect(content, `${file} must advertise 1-command install.sh project bootstrap`).toContain(
        `curl -fsSL ${installShUrl} | bash -s -- --project /path/to/repo`,
      )
      expect(content, `${file} must advertise 1-command install.ps1 bootstrap`).toContain(
        `irm ${installPs1Url} | iex`,
      )
      expect(content, `${file} must document PowerShell HMOC_PROJECT_DIR project scope`).toContain("HMOC_PROJECT_DIR")
      expect(content, `${file} must document --configure guided setup`).toContain("--configure")
      expect(content, `${file} must document same-provider isolation preset`).toContain("same-provider")
      expect(content, `${file} must document same-provider-auto isolation option`).toContain("same-provider-auto")
      expect(content, `${file} must document granularDenyPolicy option`).toContain("granularDenyPolicy")
      expect(content, `${file} must document persist-plain-reject option`).toContain("persist-plain-reject")
      expect(content, `${file} must document /acp-harnesses live UI`).toContain("/acp-harnesses")
    }

    const agentAndSkillDocs: readonly string[] = [
      "docs/agent-install.md",
      "docs/agent-install.vi.md",
      "skills/hmoc-steward-acp-onboarding/SKILL.md",
    ]
    for (const file of agentAndSkillDocs) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")
      expect(content, `${file} must advertise 1-command install.sh bootstrap`).toContain(installShUrl)
      expect(content, `${file} must advertise 1-command install.ps1 bootstrap`).toContain(installPs1Url)
      expect(content, `${file} must document HMOC_PROJECT_DIR project scope`).toContain("HMOC_PROJECT_DIR")
      expect(content, `${file} must document --configure flag`).toContain("--configure")
      expect(content, `${file} must warn agents against invoking --configure in non-TTY shells`).toMatch(/non-TTY/i)
    }

    const crossRefDocs: readonly string[] = [
      "docs/operations.md",
      "docs/operations.vi.md",
      "docs/support.md",
      "docs/support.vi.md",
    ]
    for (const file of crossRefDocs) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")
      expect(content, `${file} must cross-reference --configure`).toContain("--configure")
    }

    const supportDocs: readonly string[] = ["docs/support.md", "docs/support.vi.md"]
    for (const file of supportDocs) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")
      expect(content, `${file} must include install.sh recovery command`).toContain(installShUrl)
      expect(content, `${file} must include install.ps1 recovery command`).toContain(installPs1Url)
    }
  })

  test("docs-host-tool-boundary-and-compat-opt-in: EN and VI user docs disclose vendor built-in tool boundaries and document compatibility adapter optIn", () => {
    const enBoundaryDocs = ["README.md", "docs/operations.md"] as const
    const viBoundaryDocs = ["docs/README.vi.md", "docs/operations.vi.md"] as const

    for (const file of enBoundaryDocs) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")
      expect(content, `${file} must name bridged host tools`).toContain("`execute`")
      expect(content, `${file} must name question host tool`).toContain("`question`")
      expect(content, `${file} must name skill host tool`).toContain("`skill`")
      expect(content, `${file} must name vendor built-in filesystem/shell tools`).toContain("`read`, `edit`, `write`, `shell`")
      expect(
        content,
        `${file} must disclose that vendor built-in tools execute inside the vendor CLI outside OpenCode hooks`,
      ).toMatch(/outside OpenCode's host tool and shell hooks/i)
      expect(content, `${file} must document optIn for compatibility adapters`).toContain("optIn")
      expect(content, `${file} must document claude-acp compatibility adapter`).toContain("claude-acp")
      expect(content, `${file} must document github-copilot-acp compatibility adapter`).toContain("github-copilot-acp")
      expect(content, `${file} must document [OFF · compat] badge`).toContain("[OFF · compat]")
    }

    for (const file of viBoundaryDocs) {
      const content = readFileSync(join(REPO_ROOT, file), "utf8")
      expect(content, `${file} must name bridged host tools`).toContain("`execute`")
      expect(content, `${file} must name question host tool`).toContain("`question`")
      expect(content, `${file} must name skill host tool`).toContain("`skill`")
      expect(content, `${file} must name vendor built-in filesystem/shell tools`).toContain("`read`, `edit`, `write`, `shell`")
      expect(
        content,
        `${file} must disclose in Vietnamese that vendor built-in tools run inside vendor CLI outside OpenCode hooks`,
      ).toMatch(/nằm ngoài các hook công cụ host và hook shell của OpenCode/i)
      expect(content, `${file} must document optIn for compatibility adapters`).toContain("optIn")
      expect(content, `${file} must document claude-acp compatibility adapter`).toContain("claude-acp")
      expect(content, `${file} must document github-copilot-acp compatibility adapter`).toContain("github-copilot-acp")
      expect(content, `${file} must document [OFF · compat] badge`).toContain("[OFF · compat]")
    }
  })
})

// Advertised runnable examples must survive the parser they document. A
// fenced `options` object that sets a refused key — the retired
// `harnesses.<id>.permissionPolicy` above all — makes the published config
// unloadable, so every example in the user-facing docs is fed through the
// real `parseSetupOptions` seam rather than re-checked by hand.
describe("docs-advertised-plugin-options", () => {
  // All published user docs and onboarding assets that carry plugin-options
  // examples are fed through the real parser.
  const OPTION_DOC_FILES = [
    "README.md",
    "docs/README.vi.md",
    "docs/quickstart.md",
    "docs/quickstart.vi.md",
    "docs/agent-install.md",
    "docs/agent-install.vi.md",
    "skills/hmoc-steward-acp-onboarding/SKILL.md",
  ] as const

  const fencedJsonBlocks = (markdown: string): string[] => {
    const blocks: string[] = []
    const re = /^`{3,}jsonc?5?\s*\r?\n([\s\S]*?)^`{3,}\s*$/gm
    let match: RegExpExecArray | null
    while ((match = re.exec(markdown)) !== null) blocks.push(match[1]!)
    return blocks
  }

  const collectOptionObjects = (value: unknown, found: Record<string, unknown>[]): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collectOptionObjects(entry, found)
      return
    }
    if (value === null || typeof value !== "object") return
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "options" && entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        found.push(entry as Record<string, unknown>)
        continue
      }
      collectOptionObjects(entry, found)
    }
  }

  const retiredKeysInside = (value: unknown, path: string, hits: string[]): void => {
    if (value === null || typeof value !== "object") return
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "permissionPolicy") hits.push(`${path}.${key}`)
      retiredKeysInside(entry, `${path}.${key}`, hits)
    }
  }

  const parseFencedBlock = (block: string, file: string, index: number): unknown => {
    const errors: ParseError[] = []
    const parsed: unknown = parseJsonc(block, errors, { allowTrailingComma: true })
    if (errors.length === 0) return parsed
    const fragmentErrors: ParseError[] = []
    const fragment: unknown = parseJsonc(`{${block}}`, fragmentErrors, { allowTrailingComma: true })
    if (fragmentErrors.length === 0 && block.trimStart().startsWith(`"`)) return fragment
    throw new Error(
      `${file} advertises a malformed JSONC fenced example (block ${index + 1}) at offset ${errors[0]!.offset}`,
    )
  }

  const advertisedOptionExamples = (markdown: string, file: string): Record<string, unknown>[] => {
    const examples: Record<string, unknown>[] = []
    fencedJsonBlocks(markdown).forEach((block, index) => {
      const found: Record<string, unknown>[] = []
      collectOptionObjects(parseFencedBlock(block, file, index), found)
      examples.push(...found)
    })
    return examples
  }

  const fenced = (body: string): string => ["```jsonc", body, "```"].join("\n")

  test("docs-advertised-options-parse-clean: every fenced options example in published docs parses against the real parser and carries no retired permissionPolicy key", () => {
    const examples: { file: string; options: Record<string, unknown> }[] = []
    for (const relDocPath of OPTION_DOC_FILES) {
      const markdown = readFileSync(join(REPO_ROOT, relDocPath), "utf8")
      for (const options of advertisedOptionExamples(markdown, relDocPath)) {
        examples.push({ file: relDocPath, options })
      }
    }

    expect(examples.length, "expected advertised options examples in published docs").toBeGreaterThanOrEqual(3)
    for (const { file, options } of examples) {
      const retired: string[] = []
      retiredKeysInside(options, "options", retired)
      expect(retired, `${file} advertises a retired option key`).toEqual([])
      expect(
        () => parseSetupOptions(options),
        `${file} advertises an options example the plugin parser refuses`,
      ).not.toThrow()
    }
  })

  test("docs-advertised-options-jsonc-trailing-comma: a retired permissionPolicy cannot escape by hiding behind a valid JSONC trailing comma", () => {
    const markdown = fenced(
      `{ "plugins": [{ "options": { "harnesses": { "devin": { "bridge": true, "permissionPolicy": "ask", }, }, }, }, ] }`,
    )
    const examples = advertisedOptionExamples(markdown, "fixture.md")
    expect(examples, "the trailing-comma example must be parsed, not skipped").toHaveLength(1)
    const retired: string[] = []
    retiredKeysInside(examples[0]!, "options", retired)
    expect(retired).toEqual(["options.harnesses.devin.permissionPolicy"])
  })

  test("docs-advertised-options-malformed: a malformed advertised fence fails instead of being skipped", () => {
    const markdown = fenced(`{ "plugins": [{ "options": { "harnesses": { "devin": { "bridge": true }`)
    expect(
      () => advertisedOptionExamples(markdown, "fixture.md"),
      "a malformed advertised fence must fail the scan",
    ).toThrow(/malformed JSONC fenced example/)
  })
})
