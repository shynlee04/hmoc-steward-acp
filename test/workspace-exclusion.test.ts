import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspaceAdmissionFor, workspaceExclusionFor } from "../src/workspace-exclusion"

// REQ-HM-14: one whole-segment predicate guards both protected workspace
// roots. The fixture builds real directories and real symlinks so the
// canonical leg is filesystem truth, never a mock.
const roots: string[] = []

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-exclusion-"))
  roots.push(root)
  const gemini = join(root, "hivemind-gemini-desk")
  const extracted = join(root, ".hivemind-extracted")
  const safe = join(root, "safe-project")
  mkdirSync(join(gemini, "nested", "package"), { recursive: true })
  mkdirSync(join(extracted, "backup"), { recursive: true })
  mkdirSync(safe, { recursive: true })
  for (const lookalike of [
    "hivemind-gemini-desk-notes",
    "hivemind-gemini-desk.bak",
    "my-hivemind-gemini-desk",
    ".hivemind-extracted-copy",
    "hivemind-extracted",
  ]) {
    mkdirSync(join(root, lookalike), { recursive: true })
  }
  const aliasGemini = join(root, "alias-gemini")
  const aliasExtracted = join(root, "alias-extracted")
  const aliasNested = join(root, "alias-nested")
  const aliasSafe = join(root, "alias-safe")
  symlinkSync(gemini, aliasGemini, "dir")
  symlinkSync(join(extracted, "backup"), aliasExtracted, "dir")
  symlinkSync(join(gemini, "nested"), aliasNested, "dir")
  symlinkSync(safe, aliasSafe, "dir")
  return { root, gemini, extracted, safe, aliasGemini, aliasExtracted, aliasNested, aliasSafe }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("protected workspace exclusion", () => {
  test("matches both protected roots as complete segments, direct and nested", () => {
    const paths = fixture()
    expect(workspaceExclusionFor({ directory: paths.gemini })).toMatchObject({ segment: "hivemind-gemini-desk" })
    expect(workspaceExclusionFor({ directory: join(paths.gemini, "nested", "package") })).toMatchObject({
      segment: "hivemind-gemini-desk",
    })
    expect(workspaceExclusionFor({ directory: paths.extracted })).toMatchObject({ segment: ".hivemind-extracted" })
    expect(workspaceExclusionFor({ directory: join(paths.extracted, "backup") })).toMatchObject({
      segment: ".hivemind-extracted",
    })
    expect(workspaceExclusionFor({ directory: paths.safe })).toBeUndefined()
  })

  test("rejects lookalike names that merely contain a protected name", () => {
    const paths = fixture()
    for (const lookalike of [
      join(paths.root, "hivemind-gemini-desk-notes"),
      join(paths.root, "hivemind-gemini-desk.bak"),
      join(paths.root, "my-hivemind-gemini-desk"),
      join(paths.root, ".hivemind-extracted-copy"),
      join(paths.root, "hivemind-extracted"),
    ]) {
      expect(workspaceExclusionFor({ directory: lookalike })).toBeUndefined()
    }
  })

  test("refuses a symlink alias whose canonical target is protected", () => {
    const paths = fixture()
    expect(workspaceExclusionFor({ directory: paths.aliasGemini })).toMatchObject({
      segment: "hivemind-gemini-desk",
    })
    expect(workspaceExclusionFor({ directory: paths.aliasExtracted })).toMatchObject({
      segment: ".hivemind-extracted",
    })
    expect(workspaceExclusionFor({ directory: paths.aliasNested })).toMatchObject({
      segment: "hivemind-gemini-desk",
    })
    expect(workspaceExclusionFor({ directory: paths.aliasSafe })).toBeUndefined()
  })

  test("refuses lexical escapes that normalize into a protected root", () => {
    const paths = fixture()
    expect(workspaceExclusionFor({ directory: join(paths.safe, "..", "hivemind-gemini-desk") })).toMatchObject({
      segment: "hivemind-gemini-desk",
    })
    expect(workspaceExclusionFor({ directory: `${paths.extracted}//backup/` })).toMatchObject({
      segment: ".hivemind-extracted",
    })
  })

  test("reads the directory identities each real host location shape carries", () => {
    const paths = fixture()
    // Server Location.Info: directory + host-verified project directory and
    // canonical clone root. A protected canonical alone must refuse.
    const server = {
      directory: paths.safe,
      project: { id: "p", directory: paths.safe, canonical: paths.gemini },
    }
    expect(workspaceExclusionFor(server)).toMatchObject({ segment: "hivemind-gemini-desk" })
    expect(workspaceExclusionFor({
      directory: paths.safe,
      project: { directory: paths.gemini, canonical: paths.safe },
    })).toMatchObject({ segment: "hivemind-gemini-desk" })
    expect(workspaceExclusionFor({
      directory: paths.safe,
      project: { directory: paths.safe, canonical: paths.safe },
    })).toBeUndefined()
    // The lexical segment refuses even when the symlink's target is safe:
    // the workspace path itself sits at the protected name.
    const secondRoot = join(paths.root, "second")
    mkdirSync(secondRoot, { recursive: true })
    const protectedNamedAlias = join(secondRoot, "hivemind-gemini-desk")
    symlinkSync(paths.safe, protectedNamedAlias, "dir")
    expect(workspaceExclusionFor({ directory: protectedNamedAlias })).toMatchObject({
      segment: "hivemind-gemini-desk",
    })
    // TUI LocationRef: directory only.
    expect(workspaceExclusionFor({ directory: paths.extracted })).toMatchObject({
      segment: ".hivemind-extracted",
    })
    expect(workspaceExclusionFor({ directory: paths.safe })).toBeUndefined()
    // Boundary reads: non-string members are absent facts, never coerced.
    expect(workspaceAdmissionFor({ directory: 42, project: { canonical: "" } })).toEqual({ kind: "unknown" })
    expect(workspaceAdmissionFor(undefined)).toEqual({ kind: "unknown" })
  })

  test("the boundary decision separates allowed, protected and unknown", () => {
    const paths = fixture()
    expect(workspaceAdmissionFor({ directory: paths.safe })).toEqual({ kind: "allowed", directory: paths.safe })
    expect(workspaceAdmissionFor({ directory: paths.gemini })).toMatchObject({
      kind: "protected",
      exclusion: { segment: "hivemind-gemini-desk" },
    })
    expect(workspaceAdmissionFor({})).toEqual({ kind: "unknown" })
    expect(workspaceAdmissionFor(undefined)).toEqual({ kind: "unknown" })
  })

  test("folds win32 spelling by host platform and keeps POSIX case-exact", () => {
    const windowsPath = "C:\\Users\\dev\\HIVEMIND-GEMINI-DESK\\nested"
    for (const platform of ["win32", "darwin"] as const) {
      const options = { platform, canonicalPath: () => undefined }
      if (platform === "win32") {
        expect(workspaceExclusionFor({ directory: windowsPath }, options)).toMatchObject({
          segment: "hivemind-gemini-desk",
        })
      } else {
        expect(workspaceExclusionFor({ directory: windowsPath }, options)).toBeUndefined()
      }
      expect(workspaceExclusionFor({ directory: "/Users/dev/hivemind-gemini-desk" }, options)).toMatchObject({
        segment: "hivemind-gemini-desk",
      })
    }
  })

  test("resolves a win32 canonical path through the injected resolver", () => {
    const canonical = "C:\\Users\\dev\\HIVEMIND-GEMINI-DESK\\nested"
    const seen: string[] = []
    const resolved = workspaceExclusionFor({ directory: "C:\\work\\safe" }, {
      platform: "win32",
      canonicalPath: (identity) => {
        seen.push(identity)
        return canonical
      },
    })
    expect(seen).toEqual(["C:\\work\\safe"])
    expect(resolved).toMatchObject({ segment: "hivemind-gemini-desk", identity: canonical })
    expect(workspaceExclusionFor({ directory: "/Users/dev/safe" }, {
      platform: "win32",
      canonicalPath: () => "C:\\Users\\dev\\hivemind-gemini-desk",
    })).toMatchObject({ segment: "hivemind-gemini-desk" })
  })

  test("a missing path contributes no canonical fact while its lexical segments still decide", () => {
    const paths = fixture()
    expect(workspaceExclusionFor({ directory: join(paths.root, "absent", "nested") })).toBeUndefined()
    expect(workspaceExclusionFor({ directory: join(paths.root, "absent", "hivemind-gemini-desk") })).toMatchObject({
      segment: "hivemind-gemini-desk",
    })
  })
})
