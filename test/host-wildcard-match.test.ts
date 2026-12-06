import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { wildcardMatch, wildcardNormalize } from "../src/host-wildcard-match.mjs"
import { scopeWildcardMatch } from "../src/core/permission-policy"

// SET-25: the single verbatim host `Wildcard.match` mirror
// (util/wildcard.ts @ fedc6f208aa2bd54c1019227214568083f6380ad = v2.2.7),
// shared by src, bin/ and scripts/ — anchored ^…$; only `*`/`?` wildcards;
// `\`→`/` folded on BOTH pattern and input; every other regex metachar an
// escaped literal; trailing ` *` → `( .*)?` so the bare prefix matches;
// "s" on POSIX, "si" on win32; platform injectable.
describe("host-wildcard-match: verbatim Wildcard.match mirror", () => {
  test("only * and ? wildcard; every other regex metachar is an escaped literal", () => {
    expect(wildcardMatch("a+b", "a+b")).toBe(true)
    expect(wildcardMatch("axb", "a+b")).toBe(false)
    expect(wildcardMatch("a.b", "a.b")).toBe(true)
    expect(wildcardMatch("axb", "a.b")).toBe(false)
    expect(wildcardMatch("a(b", "a(b")).toBe(true)
    expect(wildcardMatch("a$b", "a$b")).toBe(true)
    expect(wildcardMatch("a^b", "a^b")).toBe(true)
    expect(wildcardMatch("a|b", "a|b")).toBe(true)
    expect(wildcardMatch("ab", "a|b")).toBe(false)
    expect(wildcardMatch("a[b", "a[b")).toBe(true)
    expect(wildcardMatch("a{b}", "a{b}")).toBe(true)
  })

  test("anchored match — no substring or prefix semantics", () => {
    expect(wildcardMatch("x/docs/a.md", "docs/*.md")).toBe(false)
    expect(wildcardMatch("docs/a.md/x", "docs/*.md")).toBe(false)
    expect(wildcardMatch("docs/a.md", "docs/a.md")).toBe(true)
  })

  test("* and ? are the only wildcards; * crosses / and newline via the s flag", () => {
    expect(wildcardMatch("docs/a/b/c.md", "docs/*.md")).toBe(true)
    expect(wildcardMatch("a\nb", "a*b")).toBe(true)
    expect(wildcardMatch("ab", "a?")).toBe(true)
    expect(wildcardMatch("a", "a?")).toBe(false)
    expect(wildcardMatch("a/b", "a?b")).toBe(true)
    expect(wildcardMatch("", "*")).toBe(true)
  })

  test("wildcardNormalize folds \\ to / and wildcardMatch applies it to BOTH pattern and input", () => {
    expect(wildcardNormalize("docs\\sub\\a.md")).toBe("docs/sub/a.md")
    expect(wildcardNormalize("C:\\work\\repo")).toBe("C:/work/repo")
    expect(wildcardNormalize("docs/a.md")).toBe("docs/a.md")
    expect(wildcardMatch("docs\\a.md", "docs/*.md")).toBe(true)
    expect(wildcardMatch("docs/a.md", "docs\\*.md")).toBe(true)
    expect(wildcardMatch("docs\\sub\\a.md", "docs\\sub\\*.md")).toBe(true)
  })

  test("trailing ` *` becomes `( .*)?` — the bare prefix matches, other heads do not", () => {
    expect(wildcardMatch("rm", "rm *")).toBe(true)
    expect(wildcardMatch("rm ", "rm *")).toBe(true)
    expect(wildcardMatch("rm -rf /", "rm *")).toBe(true)
    expect(wildcardMatch("rmdir", "rm *")).toBe(false)
    expect(wildcardMatch("mkdir", "rm *")).toBe(false)
    expect(wildcardMatch("edit", "edit *")).toBe(true)
    expect(wildcardMatch("edit:*", "edit *")).toBe(false)
  })

  test("action-pattern shapes the envelope relies on: bare edit vs edit:*, wildcard actions", () => {
    expect(wildcardMatch("edit", "edit")).toBe(true)
    expect(wildcardMatch("edit", "edit:*")).toBe(false)
    expect(wildcardMatch("edit", "*")).toBe(true)
    expect(wildcardMatch("edit", "e?it")).toBe(true)
    expect(wildcardMatch("edit", "shell")).toBe(false)
    expect(wildcardMatch("edit", "read")).toBe(false)
    expect(wildcardMatch("edit", "external_directory")).toBe(false)
    expect(wildcardMatch("edit", "")).toBe(false)
  })

  test("platform is injectable — win32 si, POSIX s — and defaults to the real platform", () => {
    expect(wildcardMatch("EDIT", "edit", "win32")).toBe(true)
    expect(wildcardMatch("Edit", "edit", "win32")).toBe(true)
    expect(wildcardMatch("EDIT", "edit", "darwin")).toBe(false)
    expect(wildcardMatch("EDIT", "edit", "linux")).toBe(false)
    expect(wildcardMatch("Docs/A.MD", "docs/*.md", "win32")).toBe(true)
    expect(wildcardMatch("Docs/A.MD", "docs/*.md", "darwin")).toBe(false)
    expect(wildcardMatch("a+b", "a+b")).toBe(true)
  })
})

// The mirror-extraction parity leg: scope-admission's scopeWildcardMatch
// is the shared evaluator re-exported, never a second copy — mutating the
// shared mirror must move admission behavior, and a reverted local copy
// fails this identity pin.
describe("host-wildcard-match: single evaluator shared with scope-admission", () => {
  test("scopeWildcardMatch is wildcardMatch — one real evaluator, zero copies", () => {
    expect(scopeWildcardMatch).toBe(wildcardMatch)
    expect(scopeWildcardMatch("rm", "rm *", "darwin")).toBe(true)
    expect(scopeWildcardMatch("EDIT", "edit", "win32")).toBe(true)
  })
})

// mjs ↔ d.mts parity — every runtime export is declared and every declared
// value export exists at runtime (the cross-os-platform precedent).
describe("host-wildcard-match: declaration/implementation parity", () => {
  test("every .mjs runtime export is declared in .d.mts and vice versa", async () => {
    const impl = await import("../src/host-wildcard-match.mjs")
    const declPath = fileURLToPath(new URL("../src/host-wildcard-match.d.mts", import.meta.url))
    const declText = readFileSync(declPath, "utf8")
    const declaredValues = new Set(
      [...declText.matchAll(/^export\s+(?:const|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]!),
    )
    const runtimeNames = new Set(Object.keys(impl))
    const undeclared = [...runtimeNames].filter(name => !declaredValues.has(name))
    const phantom = [...declaredValues].filter(name => !runtimeNames.has(name))
    expect(undeclared).toEqual([])
    expect(phantom).toEqual([])
  })
})
