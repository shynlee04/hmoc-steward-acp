import { describe, expect, test } from "bun:test"
import { resolve as resolvePath } from "node:path"
import { artifactPathIdentity, evaluateGovernedArtifactUpgrade } from "../src/core/artifact-upgrade"
import { decideForeignPermission, foreignPermissionFloor } from "../src/core/permission-policy"
import { observedServingVersion } from "../src/opencode/runtime/engine-policy"
import { createWorkspaceGuard, type WorkspaceGuardIo } from "../src/opencode/workspace-guard"
import { antigravityProfile } from "../src/harness-antigravity"

const shaA = "a".repeat(64)
const shaB = "b".repeat(64)
const shaD = "d".repeat(64)
const shaE = "e".repeat(64)
const binPath = "/opt/bin/agy"
const helper = { path: "/opt/bin/helper", realpath: "/opt/bin/helper", sha256: shaD }

describe("CS-SEC-03/REQ-HM-16: governed artifact upgrade identity", () => {
  test("folds win32 realpath and dependency identity case-insensitively and keeps POSIX exact", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: "C:\\Bin\\AGY.EXE", sha256: shaA, version: "1.4.3", dependencies: [{ path: "C:\\Bin\\Helper.DLL", sha256: shaD }] },
        serving: { realpath: "c:/bin/agy.exe", sha256: shaA, version: "1.4.3", dependencies: [{ path: "c:/bin/unused.dll", realpath: "C:/BIN/HELPER.DLL", sha256: shaD }] },
        platform: "win32",
      }),
    ).toEqual({ kind: "unchanged" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.4.3" },
        serving: { realpath: "/opt/bin/AGY", sha256: shaA, version: "1.4.3" },
        platform: "darwin",
      }),
    ).toEqual({ kind: "path-swap", expectedRealpath: binPath, actualRealpath: "/opt/bin/AGY" })
  })

  test("fails closed when either dependency digest is unreadable instead of comparing null === null", () => {
    const unreadable = { path: helper.path, realpath: helper.realpath, sha256: null }
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.4.3", dependencies: [unreadable] },
        serving: { realpath: binPath, sha256: shaA, version: "1.4.3", dependencies: [{ ...unreadable }] },
      }),
    ).toEqual({ kind: "dependency-changed" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.4.3", dependencies: [unreadable] },
        serving: { realpath: binPath, sha256: shaA, version: "1.4.3", dependencies: [helper] },
      }),
    ).toEqual({ kind: "dependency-changed" })
  })

  test("refuses a semver downgrade even when the digest matches", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaA, version: "1.5.22", dependencies: [helper] },
      }),
    ).toEqual({ kind: "version-downgrade", pinnedVersion: "1.5.24", servingVersion: "1.5.22" })
  })

  test("strict stage refuses same-version byte changes and cross-major bumps", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, version: "1.5.24", dependencies: [helper] },
      }),
    ).toEqual({ kind: "same-version-hash-mismatch", version: "1.5.24" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.9.9", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, version: "2.0.0", dependencies: [helper] },
      }),
    ).toEqual({ kind: "major-version-bump", pinnedVersion: "1.9.9", servingVersion: "2.0.0" })
  })

  test("strict stage re-qualifies only a greater minor/patch within the pinned major", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, version: "1.5.25", dependencies: [helper] },
      }),
    ).toEqual({ kind: "same-path-upgrade", previousSha256: shaA, previousVersion: "1.5.24" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, version: "1.9.0", dependencies: [helper] },
      }),
    ).toEqual({ kind: "same-path-upgrade", previousSha256: shaA, previousVersion: "1.5.24" })
  })

  test("strict stage refuses unverifiable version changes in either direction", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24" },
        serving: { realpath: binPath, sha256: shaB },
      }),
    ).toEqual({ kind: "unverified-version-change", pinnedVersion: "1.5.24" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA },
        serving: { realpath: binPath, sha256: shaB, version: "1.5.24" },
      }),
    ).toEqual({ kind: "unverified-version-change", servingVersion: "1.5.24" })
  })

  test("pre-spawn defers a versioned byte change to post-handshake verification", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.4.3", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, dependencies: [helper] },
        stage: "pre-spawn",
      }),
    ).toEqual({ kind: "pending-version-verification", previousSha256: shaA, previousVersion: "1.4.3" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, version: "1.5.25", dependencies: [helper] },
        stage: "pre-spawn",
      }),
    ).toEqual({ kind: "same-path-upgrade", previousSha256: shaA, previousVersion: "1.5.24" })
  })

  test("pre-spawn refuses an unversioned byte change without a version to defer to", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, version: "1.5.24", dependencies: [helper] },
        stage: "pre-spawn",
      }),
    ).toEqual({ kind: "unverified-version-change", servingVersion: "1.5.24" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaB, version: "1.5.22", dependencies: [helper] },
        stage: "pre-spawn",
      }),
    ).toEqual({ kind: "version-downgrade", pinnedVersion: "1.5.24", servingVersion: "1.5.22" })
  })

  test("a same-digest artifact with matching dependencies reports unchanged", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [{ ...helper }] },
      }),
    ).toEqual({ kind: "unchanged" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [helper] },
        serving: { realpath: binPath, sha256: shaA, version: "1.5.24", dependencies: [{ ...helper, sha256: shaE }] },
      }),
    ).toEqual({ kind: "dependency-changed" })
  })

  test("artifactPathIdentity folds win32 separators and case while POSIX stays exact", () => {
    expect(artifactPathIdentity("C:\\Bin\\AGY.EXE", "win32")).toBe(artifactPathIdentity("c:/bin/agy.exe", "win32"))
    expect(artifactPathIdentity("C:\\bin\\agy.exe", "win32")).not.toBe(artifactPathIdentity("C:\\bin\\other.exe", "win32"))
    expect(artifactPathIdentity("/opt/bin/agy", "darwin")).toBe("/opt/bin/agy")
    expect(artifactPathIdentity("/opt/bin/agy", "darwin")).not.toBe(artifactPathIdentity("/opt/bin/AGY", "darwin"))
  })
})

describe("REQ-HM-16: observed serving version precedence", () => {
  const provenance = (version: string | null) => ({ path: binPath, version })

  test("prefers the live handshake version over the recorded one", () => {
    expect(
      observedServingVersion({
        provenance: provenance("1.4.3"),
        capabilities: { initialized: { agentInfo: { name: "agy", version: "1.5.24" } } },
      }),
    ).toBe("1.5.24")
  })

  test("falls back to the recorded managed-install version when the handshake omits or blanks it", () => {
    expect(observedServingVersion({ provenance: provenance("1.4.3"), capabilities: {} })).toBe("1.4.3")
    expect(
      observedServingVersion({
        provenance: provenance("1.4.3"),
        capabilities: { initialized: { agentInfo: { name: "agy", version: "  " } } },
      }),
    ).toBe("1.4.3")
  })

  test("returns undefined when no non-empty version was observed", () => {
    expect(observedServingVersion({ provenance: provenance(null), capabilities: {} })).toBeUndefined()
    expect(
      observedServingVersion({
        provenance: provenance(null),
        capabilities: { initialized: { agentInfo: { name: "agy", version: "" } } },
      }),
    ).toBeUndefined()
  })
})

describe("REQ-HM-16: antigravity artifact dependency declaration", () => {
  test("standalone agy declares no companion while the managed par declares localharness_external", () => {
    const dependenciesFor = (executable: string): readonly string[] =>
      antigravityProfile.launch.artifactDependencies?.(executable) ?? []

    expect(dependenciesFor("/opt/bin/agy")).toEqual([])
    expect(dependenciesFor("C:\\bin\\agy.exe")).toEqual([])
    expect(dependenciesFor("/opt/bin/agy_acp_server.par")).toEqual(["/opt/bin/localharness_external"])
    expect(dependenciesFor("C:\\bin\\agy_acp_server.exe")).toEqual(["C:\\bin\\localharness_external.exe"])
  })
})

describe("CS-SEC-02: Darwin plan-root case folding", () => {
  const planTree = ["/", "/repo", "/Users", "/Users/tester", "/Users/tester/.opencode", "/Users/tester/.opencode/plan"]

  const planGuardIo = (caseInsensitive: boolean): WorkspaceGuardIo => {
    const existing = new Set(planTree)
    const requireExisting = (value: string): string => {
      const absolute = resolvePath(value)
      if (caseInsensitive) {
        const match = [...existing].find((candidate) => candidate.toLowerCase() === absolute.toLowerCase())
        if (match !== undefined) return match
      } else if (existing.has(absolute)) {
        return absolute
      }
      throw Object.assign(new Error(`ENOENT: ${absolute}`), { code: "ENOENT" })
    }
    return {
      realpath: async (value) => requireExisting(value),
      lstat: async (value) => {
        requireExisting(value)
        return { isSymbolicLink: () => false }
      },
      readlink: async (value) => {
        throw Object.assign(new Error(`EINVAL: ${value}`), { code: "EINVAL" })
      },
    }
  }

  test("a case-variant APFS plan path is allowed only when the volume's live probe folds case", async () => {
    const folding = createWorkspaceGuard({ cwd: "/repo", platform: "darwin", homedir: "/Users/tester", io: planGuardIo(true) })
    folding.setPlanWriteAllowed?.("s_plan", true)
    expect(
      await folding.authorize({ sessionId: "s_plan", action: "edit", resources: ["/Users/tester/.opencode/PLAN/my-plan.md"] }),
    ).toEqual({ kind: "allow" })

    const strict = createWorkspaceGuard({ cwd: "/repo", platform: "darwin", homedir: "/Users/tester", io: planGuardIo(false) })
    strict.setPlanWriteAllowed?.("s_plan", true)
    expect(
      await strict.authorize({ sessionId: "s_plan", action: "edit", resources: ["/Users/tester/.opencode/PLAN/my-plan.md"] }),
    ).toMatchObject({ kind: "deny" })
    expect(
      await strict.authorize({ sessionId: "s_plan", action: "edit", resources: ["/Users/tester/.opencode/plan/my-plan.md"] }),
    ).toEqual({ kind: "allow" })
  })
})

describe("CS-SEC-02: permission floor containment and protected anchors", () => {
  test("home-relative and traversing operands never acquire the project subtree allowance", () => {
    const floor = foreignPermissionFloor("/repo", "darwin")
    for (const resource of [
      "~/secret",
      "~",
      "~otheruser/secret",
      "file:///etc/passwd",
      "/repo/../../etc/passwd",
      "/repo/../sibling/a.ts",
    ]) {
      expect(decideForeignPermission({ rules: [], floor, action: "edit", resources: [resource] }))
        .toEqual({ effect: "ask", reason: "no-permission-rule" })
    }
    expect(decideForeignPermission({ rules: [], floor, action: "edit", resources: ["/repo/src/../src/a.ts"] }))
      .toEqual({ effect: "allow", reason: "project-subtree" })
  })

  test("anchor matching collapses dot segments and keeps home-relative paths home-relative", () => {
    const floor = foreignPermissionFloor("/repo", "darwin")
    for (const resource of [
      "/repo/.env/.",
      "/repo/./src/../.env",
      "~/.gemini",
      "~/.gemini/antigravity-cli/settings.json",
      "~/.gemini/../.ssh/id_rsa",
    ]) {
      expect(decideForeignPermission({ rules: [], floor, action: "read", resources: [resource] }))
        .toEqual({ effect: "deny", reason: "protected-anchor" })
    }
    expect(decideForeignPermission({ rules: [], floor, action: "read", resources: ["/repo/src/a.ts"] }))
      .toEqual({ effect: "allow", reason: "global-read" })
  })

  test("win32 resolves dot segments and folds protected anchors on its own platform", () => {
    const floor = foreignPermissionFloor("C:\\Repo\\Project", "win32")
    expect(decideForeignPermission({
      rules: [],
      floor,
      action: "edit",
      resources: ["C:\\Repo\\Project\\src\\..\\src\\a.ts"],
    })).toEqual({ effect: "allow", reason: "project-subtree" })
    expect(decideForeignPermission({
      rules: [],
      floor,
      action: "edit",
      resources: ["C:\\Repo\\Project\\..\\Project-Other\\a.ts"],
    })).toEqual({ effect: "ask", reason: "no-permission-rule" })
    expect(decideForeignPermission({
      rules: [],
      floor,
      action: "read",
      resources: ["C:\\Users\\u\\.gemini\\antigravity-cli\\settings.json"],
    })).toEqual({ effect: "deny", reason: "protected-anchor" })
  })
})
