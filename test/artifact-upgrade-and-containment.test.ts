import { describe, expect, test } from "bun:test"
import { resolve as resolvePath } from "node:path"
import { artifactPathIdentity, evaluateGovernedArtifactUpgrade } from "../src/core/artifact-upgrade"
import { isManagedCellarUpgradePath } from "../src/cross-os-platform"
import { decideForeignPermission, foreignPermissionFloor } from "../src/core/permission-policy"
import { observedServingVersion } from "../src/opencode/runtime/engine-policy"
import { createWorkspaceGuard, type WorkspaceGuardIo } from "../src/opencode/workspace-guard"
import { antigravityProfile } from "../src/harness-antigravity"
import { ALL_PROTECTED_ANCHORS } from "../src/harnesses/registry"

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
    ).toEqual({ kind: "major-upgrade-requires-requalify", pinnedVersion: "1.9.9", servingVersion: "2.0.0" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "2026.12.10" },
        serving: { realpath: binPath, sha256: shaB, version: "2027.01.05" },
      }),
    ).toEqual({ kind: "major-upgrade-requires-requalify", pinnedVersion: "2026.12.10", servingVersion: "2027.01.05" })
  })

  test("strict stage admits verified managed-cellar upgrades and prerelease advances while failing closed on cellar downgrades or non-cellar swaps", () => {
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { path: "/opt/homebrew/bin/agy", realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" },
        resolvedPathRealpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy",
        serving: { path: "/opt/homebrew/bin/agy", realpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy", sha256: shaB, version: "1.5.25" },
        platform: "darwin",
      }),
    ).toEqual({
      kind: "managed-cellar-upgrade",
      manager: "homebrew-cellar",
      previousRealpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy",
      nextRealpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy",
      previousSha256: shaA,
      previousVersion: "1.5.24",
    })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.6.1" },
        serving: { realpath: binPath, sha256: shaB, version: "1.6.2-beta.1" },
      }),
    ).toEqual({ kind: "same-path-upgrade", previousSha256: shaA, previousVersion: "1.6.1" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: binPath, sha256: shaA, version: "1.6.2" },
        serving: { realpath: binPath, sha256: shaB, version: "1.6.2-rc.1" },
      }),
    ).toEqual({ kind: "version-downgrade", pinnedVersion: "1.6.2", servingVersion: "1.6.2-rc.1" })

    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: { realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" },
        resolvedPathRealpath: "/tmp/swap/agy",
        serving: { realpath: "/tmp/swap/agy", sha256: shaB, version: "1.5.25" },
        platform: "darwin",
      }),
    ).toEqual({
      kind: "path-swap",
      expectedRealpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy",
      actualRealpath: "/tmp/swap/agy",
    })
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

  test("recognized manager version major leaps refuse major-upgrade-requires-requalify in both pre-spawn and strict stages", () => {
    const majorCases = [
      {
        label: "homebrew-1.5.24-to-2.0.0",
        platform: "darwin",
        wrapper: "/opt/homebrew/bin/agy",
        prev: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy",
        next: "/opt/homebrew/Cellar/agy/2.0.0/bin/agy",
        pinnedVer: "1.5.24",
        servingVer: "2.0.0",
        expectedPinned: "1.5.24",
        expectedServing: "2.0.0",
        sameHash: false,
      },
      {
        label: "nvm-node-v22-to-v24-same-hash",
        platform: "linux",
        wrapper: "/home/u/.local/bin/claude-agent-acp",
        prev: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        next: "/home/u/.nvm/versions/node/v24.0.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        pinnedVer: "0.118.1",
        servingVer: "0.118.1",
        expectedPinned: "v22.14.0",
        expectedServing: "v24.0.0",
        sameHash: true,
      },
      {
        label: "nvm-node-v22-to-v24-bumped-package",
        platform: "linux",
        wrapper: "/home/u/.local/bin/claude-agent-acp",
        prev: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        next: "/home/u/.nvm/versions/node/v24.0.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        pinnedVer: "0.118.1",
        servingVer: "0.118.2",
        expectedPinned: "v22.14.0",
        expectedServing: "v24.0.0",
        sameHash: false,
      },
      {
        label: "fnm-node-v22-to-v24",
        platform: "darwin",
        wrapper: "/Users/u/.local/bin/copilot",
        prev: "/Users/u/.fnm/node-versions/v22.14.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
        next: "/Users/u/.fnm/node-versions/v24.0.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
        pinnedVer: "1.0.129",
        servingVer: "1.0.130",
        expectedPinned: "v22.14.0",
        expectedServing: "v24.0.0",
        sameHash: false,
      },
      {
        label: "win32-nvm-drive-root-v22-to-v24",
        platform: "win32",
        wrapper: "C:\\Program Files\\nodejs\\claude-agent-acp.cmd",
        prev: "C:\\nvm\\v22.14.0\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js",
        next: "C:\\nvm\\v24.0.0\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js",
        pinnedVer: "0.118.1",
        servingVer: "0.118.1",
        expectedPinned: "v22.14.0",
        expectedServing: "v24.0.0",
        sameHash: true,
      },
      {
        label: "scoop-drive-root-1.5.24-to-2.0.0",
        platform: "win32",
        wrapper: "C:\\scoop\\shims\\agy.exe",
        prev: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe",
        next: "C:\\scoop\\apps\\agy\\2.0.0\\agy.exe",
        pinnedVer: "1.5.24",
        servingVer: "2.0.0",
        expectedPinned: "1.5.24",
        expectedServing: "2.0.0",
        sameHash: false,
      },
      {
        label: "mise-calver-2026-to-2027",
        platform: "linux",
        wrapper: "/home/u/.local/bin/cursor-agent",
        prev: "/home/u/.local/share/mise/installs/cursor/2026.12.10/bin/cursor-agent",
        next: "/home/u/.local/share/mise/installs/cursor/2027.01.05/bin/cursor-agent",
        pinnedVer: "2026.12.10",
        servingVer: "2027.01.05",
        expectedPinned: "2026.12.10",
        expectedServing: "2027.01.05",
        sameHash: false,
      },
    ] as const

    for (const c of majorCases) {
      const servingSha = c.sameHash ? shaA : shaB
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { path: c.wrapper, realpath: c.prev, sha256: shaA, version: c.pinnedVer },
          resolvedPathRealpath: c.next,
          serving: { path: c.wrapper, realpath: c.next, sha256: servingSha },
          platform: c.platform,
          stage: "pre-spawn",
        }),
        `${c.label} pre-spawn`,
      ).toEqual({
        kind: "major-upgrade-requires-requalify",
        pinnedVersion: c.expectedPinned,
        servingVersion: c.expectedServing,
      })

      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { path: c.wrapper, realpath: c.prev, sha256: shaA, version: c.pinnedVer },
          resolvedPathRealpath: c.next,
          serving: { path: c.wrapper, realpath: c.next, sha256: servingSha, version: c.servingVer },
          platform: c.platform,
          stage: "strict",
        }),
        `${c.label} strict`,
      ).toEqual({
        kind: "major-upgrade-requires-requalify",
        pinnedVersion: c.expectedPinned,
        servingVersion: c.expectedServing,
      })
    }

    // Downgrade on node cellar remains fail-closed even when package version increases.
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: {
          path: "/home/u/.local/bin/claude-agent-acp",
          realpath: "/home/u/.nvm/versions/node/v24.0.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
          sha256: shaA,
          version: "0.118.1",
        },
        resolvedPathRealpath: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        serving: {
          path: "/home/u/.local/bin/claude-agent-acp",
          realpath: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
          sha256: shaB,
          version: "0.118.2",
        },
        platform: "linux",
      }),
    ).toEqual({
      kind: "version-downgrade",
      pinnedVersion: "v24.0.0",
      servingVersion: "v22.14.0",
    })
  })

  test("isManagedCellarUpgradePath requires trusted absolute local roots, allows drive-root nvm/scoop, WSL scoop, and ~/.fnm, and rejects UNC, relative, traversal, and slot/root/tail swaps", () => {
    const allowed = [
      {
        label: "win32-drive-root-nvm",
        platform: "win32",
        prev: "C:\\nvm\\v22.14.0\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js",
        next: "C:\\nvm\\v22.14.1\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js",
        manager: "nvm",
        root: "c:/nvm",
        pkg: "node",
        tail: "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
      },
      {
        label: "win32-drive-root-scoop",
        platform: "win32",
        prev: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe",
        next: "C:\\scoop\\apps\\agy\\1.5.25\\agy.exe",
        manager: "scoop",
        root: "c:/scoop/apps",
        pkg: "agy",
        tail: "agy.exe",
      },
      {
        label: "wsl-mnt-c-scoop-root",
        platform: "linux",
        prev: "/mnt/c/scoop/apps/agy/1.5.24/agy.exe",
        next: "/mnt/c/scoop/apps/agy/1.5.25/agy.exe",
        manager: "scoop",
        root: "/mnt/c/scoop/apps",
        pkg: "agy",
        tail: "agy.exe",
      },
      {
        label: "wsl-mnt-c-user-scoop",
        platform: "linux",
        prev: "/mnt/c/Users/u/scoop/apps/agy/1.5.24/agy.exe",
        next: "/mnt/c/Users/u/scoop/apps/agy/1.5.25/agy.exe",
        manager: "scoop",
        root: "/mnt/c/Users/u/scoop/apps",
        pkg: "agy",
        tail: "agy.exe",
      },
      {
        label: "wsl-mnt-c-drive-root-nvm",
        platform: "linux",
        prev: "/mnt/c/nvm/v22.14.0/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        next: "/mnt/c/nvm/v22.14.1/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        manager: "nvm",
        root: "/mnt/c/nvm",
        pkg: "node",
        tail: "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
      },
      {
        label: "posix-dot-fnm",
        platform: "darwin",
        prev: "/Users/u/.fnm/node-versions/v24.21.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
        next: "/Users/u/.fnm/node-versions/v24.22.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
        manager: "fnm",
        root: "/Users/u/.fnm/node-versions",
        pkg: "node",
        tail: "installation/lib/node_modules/@github/copilot/npm-loader.js",
      },
      {
        label: "win32-dot-fnm",
        platform: "win32",
        prev: "C:\\Users\\u\\.fnm\\node-versions\\v24.21.0\\installation\\node_modules\\@github\\copilot\\npm-loader.js",
        next: "C:\\Users\\u\\.fnm\\node-versions\\v24.22.0\\installation\\node_modules\\@github\\copilot\\npm-loader.js",
        manager: "fnm",
        root: "c:/users/u/.fnm/node-versions",
        pkg: "node",
        tail: "installation/node_modules/@github/copilot/npm-loader.js",
      },
    ] as const

    for (const c of allowed) {
      expect(isManagedCellarUpgradePath(c.prev, c.next, c.platform), c.label).toEqual({
        manager: c.manager,
        managerRoot: c.root,
        packageKey: c.pkg,
        previousVersionSegment: expect.any(String),
        nextVersionSegment: expect.any(String),
        relativeTail: c.tail,
      })
    }

    const rejected = [
      // UNC paths (Windows & POSIX double-slash)
      { label: "win32-unc-scoop", platform: "win32", prev: "\\\\server\\share\\scoop\\apps\\agy\\1.5.24\\agy.exe", next: "\\\\server\\share\\scoop\\apps\\agy\\1.5.25\\agy.exe" },
      { label: "win32-unc-devin", platform: "win32", prev: "\\\\server\\share\\devin\\cli\\_versions\\3000.17.27\\bin\\devin.exe", next: "\\\\server\\share\\devin\\cli\\_versions\\3000.17.28\\bin\\devin.exe" },
      { label: "win32-unc-fwd-slash", platform: "win32", prev: "//server/share/nvm/v22.14.0/node.exe", next: "//server/share/nvm/v22.14.1/node.exe" },
      { label: "win32-device-unc", platform: "win32", prev: "\\\\?\\UNC\\server\\share\\scoop\\apps\\agy\\1.5.24\\agy.exe", next: "\\\\?\\UNC\\server\\share\\scoop\\apps\\agy\\1.5.25\\agy.exe" },
      { label: "posix-double-slash-unc", platform: "linux", prev: "//server/share/devin/cli/_versions/3000.17.27/bin/devin", next: "//server/share/devin/cli/_versions/3000.17.28/bin/devin" },
      { label: "posix-double-slash-brew", platform: "darwin", prev: "//server/opt/homebrew/Cellar/agy/1.5.24/bin/agy", next: "//server/opt/homebrew/Cellar/agy/1.5.25/bin/agy" },
      // Relative & drive-relative paths
      { label: "posix-relative-devin", platform: "linux", prev: "local/devin/cli/_versions/3000.17.27/bin/devin", next: "local/devin/cli/_versions/3000.17.28/bin/devin" },
      { label: "posix-relative-fnm", platform: "darwin", prev: "./.fnm/node-versions/v24.21.0/installation/bin/copilot", next: "./.fnm/node-versions/v24.22.0/installation/bin/copilot" },
      { label: "posix-relative-nvm", platform: "linux", prev: ".nvm/versions/node/v22.14.0/bin/node", next: ".nvm/versions/node/v22.14.1/bin/node" },
      { label: "win32-relative-scoop", platform: "win32", prev: "scoop\\apps\\agy\\1.5.24\\agy.exe", next: "scoop\\apps\\agy\\1.5.25\\agy.exe" },
      { label: "win32-drive-relative-scoop", platform: "win32", prev: "C:scoop\\apps\\agy\\1.5.24\\agy.exe", next: "C:scoop\\apps\\agy\\1.5.25\\agy.exe" },
      { label: "win32-rooted-no-drive-nvm", platform: "win32", prev: "\\nvm\\v22.14.0\\node.exe", next: "\\nvm\\v22.14.1\\node.exe" },
      { label: "win32-posix-path", platform: "win32", prev: "/Users/u/devin/cli/_versions/3000.17.27/bin/devin", next: "/Users/u/devin/cli/_versions/3000.17.28/bin/devin" },
      { label: "posix-win32-path", platform: "linux", prev: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe", next: "C:\\scoop\\apps\\agy\\1.5.25\\agy.exe" },
      // Traversal / dot segments
      { label: "posix-traversal", platform: "darwin", prev: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", next: "/opt/homebrew/Cellar/agy/1.5.25/bin/../../1.5.25/bin/agy" },
      { label: "win32-traversal", platform: "win32", prev: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe", next: "C:\\scoop\\apps\\agy\\1.5.25\\..\\1.5.25\\agy.exe" },
      { label: "posix-dot-seg", platform: "darwin", prev: "/opt/homebrew/Cellar/agy/1.5.24/./bin/agy", next: "/opt/homebrew/Cellar/agy/1.5.25/./bin/agy" },
      // Lookalike root names (no broadened trust)
      { label: "win32-evilnvm", platform: "win32", prev: "C:\\evilnvm\\v22.14.0\\node.exe", next: "C:\\evilnvm\\v22.14.1\\node.exe" },
      { label: "win32-evilscoop", platform: "win32", prev: "C:\\evilscoop\\apps\\agy\\1.5.24\\agy.exe", next: "C:\\evilscoop\\apps\\agy\\1.5.25\\agy.exe" },
      { label: "wsl-evilscoop", platform: "linux", prev: "/mnt/c/evilscoop/apps/agy/1.5.24/agy.exe", next: "/mnt/c/evilscoop/apps/agy/1.5.25/agy.exe" },
      { label: "darwin-not-wsl-scoop", platform: "darwin", prev: "/mnt/c/scoop/apps/agy/1.5.24/agy.exe", next: "/mnt/c/scoop/apps/agy/1.5.25/agy.exe" },
      { label: "darwin-not-wsl-nvm", platform: "darwin", prev: "/mnt/c/nvm/v22.14.0/node.exe", next: "/mnt/c/nvm/v22.14.1/node.exe" },
      // Unparseable cellar version segments must never match and bypass major/downgrade gates
      { label: "four-part-node-cellar-major", platform: "linux", prev: "/home/u/.nvm/versions/node/v22.14.0.1/lib/node_modules/pkg/index.js", next: "/home/u/.nvm/versions/node/v24.0.0.1/lib/node_modules/pkg/index.js" },
      { label: "tilde-cellar-downgrade", platform: "darwin", prev: "/opt/homebrew/Cellar/agy/1.5.24~rc1/bin/agy", next: "/opt/homebrew/Cellar/agy/1.5.23~rc1/bin/agy" },
      { label: "alpha-rev-cellar-major", platform: "darwin", prev: "/opt/homebrew/Cellar/agy/1.5.24_alpha/bin/agy", next: "/opt/homebrew/Cellar/agy/2.0.0_alpha/bin/agy" },
      // Root / slot / tail mismatches
      { label: "root-mismatch-scoop", platform: "win32", prev: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe", next: "C:\\Users\\u\\scoop\\apps\\agy\\1.5.25\\agy.exe" },
      { label: "drive-mismatch-nvm", platform: "win32", prev: "C:\\nvm\\v22.14.0\\node.exe", next: "D:\\nvm\\v22.14.1\\node.exe" },
      { label: "slot-mismatch-scoop", platform: "win32", prev: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe", next: "C:\\scoop\\apps\\other\\1.5.25\\agy.exe" },
      { label: "tail-mismatch-fnm", platform: "darwin", prev: "/Users/u/.fnm/node-versions/v24.21.0/installation/bin/copilot", next: "/Users/u/.fnm/node-versions/v24.22.0/installation/bin/other" },
      { label: "tail-mismatch-nvm", platform: "linux", prev: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@a/cli/index.js", next: "/home/u/.nvm/versions/node/v22.14.1/lib/node_modules/@b/cli/index.js" },
      { label: "same-version", platform: "win32", prev: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe", next: "C:\\scoop\\apps\\agy\\1.5.24\\agy.exe" },
    ] as const

    for (const c of rejected) {
      expect(isManagedCellarUpgradePath(c.prev, c.next, c.platform), c.label).toBeUndefined()
    }

    // Unparseable 4-part node cellar major jump must fail closed (never bypass major gate).
    expect(
      evaluateGovernedArtifactUpgrade({
        pinned: {
          path: "/home/u/.local/bin/claude-agent-acp",
          realpath: "/home/u/.nvm/versions/node/v22.14.0.1/lib/node_modules/pkg/index.js",
          sha256: shaA,
          version: "0.118.1",
        },
        resolvedPathRealpath: "/home/u/.nvm/versions/node/v24.0.0.1/lib/node_modules/pkg/index.js",
        serving: {
          path: "/home/u/.local/bin/claude-agent-acp",
          realpath: "/home/u/.nvm/versions/node/v24.0.0.1/lib/node_modules/pkg/index.js",
          sha256: shaB,
          version: "0.118.2",
        },
        platform: "linux",
      }).kind,
    ).toBe("path-swap")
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
    const floor = foreignPermissionFloor("/repo", "darwin", ALL_PROTECTED_ANCHORS)
    for (const resource of [
      "/repo/.env/.",
      "/repo/./src/../.env",
      "~/.gemini",
      "~/.gemini/antigravity-cli/settings.json",
      "~/.gemini/../.ssh/id_rsa",
    ]) {
      expect(decideForeignPermission({ rules: [], floor, action: "read", resources: [resource] }))
        .toEqual({ effect: "ask", reason: "protected-anchor" })
    }
    expect(decideForeignPermission({ rules: [], floor, action: "read", resources: ["/repo/src/a.ts"] }))
      .toEqual({ effect: "allow", reason: "global-read" })
  })

  test("win32 resolves dot segments and folds protected anchors on its own platform", () => {
    const floor = foreignPermissionFloor("C:\\Repo\\Project", "win32", ALL_PROTECTED_ANCHORS)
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
    })).toEqual({ effect: "ask", reason: "protected-anchor" })
  })
})
