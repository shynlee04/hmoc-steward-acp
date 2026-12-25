import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testRender, useRenderer } from "@opentui/solid"
import rootPlugin from "../index"
import type { CatalogEvidence } from "../src/acp-session-core"
import {
  evaluateLegacyDisable,
  planLegacyDisableConfigSources,
} from "../src/core/legacy-disable"
import {
  createMigrationReceipt,
  parseMigrationReceipt,
  planPluginIdMigration,
  serializeMigrationReceipt,
  summarizePluginIdMigration,
} from "../src/core/plugin-id-migration"
import { createCatalogPublisher } from "../src/delegation/catalog-publish"
import { setupDelegation } from "../src/delegation/server"
import { runPluginIdMigration } from "../src/delegation/startup-compat"
import { antigravityManagedRoot } from "../src/harness-antigravity"
import { ALL_MANAGED_MIGRATION_ROOTS } from "../src/harnesses/registry"
import { githubCopilotProfile, REGISTERED_PROFILES } from "../src/harness-profile"
import { createAccountDirOps } from "../src/opencode/account-dir-ops"
import { isWindowsPlatform, resolveCrossOsEnv } from "../src/cross-os-platform"
import { createProcessOwnership, PLUGIN_ID } from "../src/process-ownership"
import tuiPlugin from "../tui"
import { createTestContext } from "./support/context"
import { tick, untilFrame } from "./support/drive"
import { pluginHostDouble } from "./support/plugin-host"
import { mountPsychoscriptGui, nodeText } from "./support/psychoscript-gui"

const ROOT = join(import.meta.dir, "..")
const tempDirs: string[] = []
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const cleanups: Array<() => Promise<void> | void> = []
const savedEnv = new Map<string, string | undefined>()
const setScopedEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const [key, prev] of savedEnv.entries()) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("unified PLUGIN_ID and dual-mirrored host generation", () => {
  test("server, TUI, GUI manifest, installer, and on-disk roots unify on hmoc-steward-acp", () => {
    expect(PLUGIN_ID).toBe("hmoc-steward-acp")
    expect(rootPlugin.id).toBe("hmoc-steward-acp")
    expect(tuiPlugin.id).toBe("hmoc-steward-acp")
    expect(readFileSync(join(ROOT, "gui", "plugin.toml"), "utf8")).toContain('id = "hmoc-steward-acp"')
    const installerSrc = readFileSync(join(ROOT, "bin", "hmoc-steward-acp.mjs"), "utf8")
    expect(installerSrc).toContain('const PLUGIN_ID = "hmoc-steward-acp"')

    const osEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", env: { XDG_DATA_HOME: "/xdg-data", HOME: "/home/dev" } })
    expect(antigravityManagedRoot(osEnv.env, "darwin", "/home/dev", "arm64")).toContain("/opencode/hmoc-steward-acp/antigravity-acp/")
    const accountOps = createAccountDirOps({ osEnv, caller: "acp-v2-60-test" })
    expect(accountOps.accountsRootFor("devin")).toBe("/xdg-data/opencode/hmoc-steward-acp/accounts/devin")
  })

  test("hostGeneration checks and mirrors both current and legacy globalThis symbols across upgrade and rollback", async () => {
    const newSym = Symbol.for("hmoc-steward-acp.host-generation")
    const legacySym = Symbol.for("hivemind-steward-oc-devin.host-generation")
    const prevNew = Reflect.get(globalThis, newSym)
    const prevLegacy = Reflect.get(globalThis, legacySym)

    try {
      // Case 1: Upgrade in-process (legacy symbol already populated by rollback 5c06069a)
      Reflect.deleteProperty(globalThis, newSym)
      Reflect.set(globalThis, legacySym, "gen-from-legacy-5c06069a")
      const dir1 = makeTempDir("hmoc-gen-upgrade-")
      const reapedSignals: number[] = []
      const ownership1 = createProcessOwnership({
        dataDir: dir1,
        runId: "run-new-upgrade",
        report: () => {},
        ops: {
          probePid: () => "alive",
          probeGroup: () => "alive",
          signalPid: (pid) => { reapedSignals.push(pid) },
          signalGroup: (pgid) => { reapedSignals.push(pgid) },
          listGroupMembers: async () => [],
          processIdentity: async () => ({ startedAt: "t0", command: "devin acp" }),
        },
      })
      const recorded1 = await ownership1.recordOwnedProcess({
        harness: "devin",
        leaderPid: 42001,
        processGroupId: 42001,
        argv: ["devin", "acp"],
      })
      expect(recorded1.hostGeneration).toBe("gen-from-legacy-5c06069a")
      expect(Reflect.get(globalThis, newSym)).toBe("gen-from-legacy-5c06069a")
      expect(Reflect.get(globalThis, legacySym)).toBe("gen-from-legacy-5c06069a")

      // A sibling record from the legacy generation with same hostPid is spared on reconcile
      writeFileSync(
        join(ownership1.storeDir, "42002.json"),
        JSON.stringify({
          version: 1,
          ownerRunId: "run-legacy-sibling",
          harness: "devin",
          leaderPid: 42002,
          processGroupId: 42002,
          leaderStartedAt: "t0",
          leaderCommand: "devin acp",
          argv: ["devin", "acp"],
          startedAt: "2026-12-23T00:00:00.000Z",
          hostPid: process.pid,
          hostGeneration: "gen-from-legacy-5c06069a",
        }),
      )
      const rec1 = await ownership1.reconcileOwnedProcesses()
      expect(rec1.reaped).toEqual([])
      expect(reapedSignals).toEqual([])

      // Case 2: Fresh process (neither symbol set) mints one UUID and mirrors to BOTH symbols so rollback spares it
      Reflect.deleteProperty(globalThis, newSym)
      Reflect.deleteProperty(globalThis, legacySym)
      const dir2 = makeTempDir("hmoc-gen-fresh-")
      const ownership2 = createProcessOwnership({
        dataDir: dir2,
        runId: "run-fresh-new",
        report: () => {},
        ops: {
          probePid: () => "dead",
          probeGroup: () => "dead",
          signalPid: () => {},
          signalGroup: () => {},
          listGroupMembers: async () => [],
          processIdentity: async () => undefined,
        },
      })
      const recorded2 = await ownership2.recordOwnedProcess({
        harness: "devin",
        leaderPid: 42003,
        processGroupId: 42003,
        argv: ["devin", "acp"],
      })
      expect(typeof recorded2.hostGeneration).toBe("string")
      expect(recorded2.hostGeneration!.length).toBeGreaterThan(0)
      expect(Reflect.get(globalThis, newSym)).toBe(recorded2.hostGeneration)
      expect(Reflect.get(globalThis, legacySym)).toBe(recorded2.hostGeneration)
    } finally {
      if (prevNew === undefined) Reflect.deleteProperty(globalThis, newSym)
      else Reflect.set(globalThis, newSym, prevNew)
      if (prevLegacy === undefined) Reflect.deleteProperty(globalThis, legacySym)
      else Reflect.set(globalThis, legacySym, prevLegacy)
    }
  })
})

describe("idempotent on-disk migration from legacy plugin ID", () => {
  test("setupDelegation migrates missing legacy files with safe modes, preserves target and legacy files, retries partial runs, and is idempotent", async () => {
    const root = makeTempDir("hmoc-migrate-")
    const xdgData = join(root, "xdg-data")
    const xdgConfig = join(root, "xdg-config")
    const projectDir = join(root, "project")
    const legacyRoot = join(xdgData, "opencode", "hivemind-steward-oc-devin")
    const targetRoot = join(xdgData, "opencode", "hmoc-steward-acp")
    mkdirSync(join(legacyRoot, "accounts", "devin", "acct-1"), { recursive: true })
    mkdirSync(join(legacyRoot, "antigravity-acp", "1.4.3"), { recursive: true })
    mkdirSync(join(legacyRoot, "owned-processes"), { recursive: true })
    mkdirSync(join(xdgConfig, "opencode"), { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    const legacySecrets = JSON.stringify({ v: 1, entries: { "legacy-k": "legacy-secret" } })
    const newerTargetSecrets = JSON.stringify({ v: 1, entries: { "new-k": "keep-me" } })
    writeFileSync(join(legacyRoot, "provider-secrets.json"), legacySecrets, { mode: 0o644 })
    writeFileSync(join(legacyRoot, "accounts", "devin", "acct-1", "token.json"), '{"tok":"abc"}\n', { mode: 0o644 })
    writeFileSync(join(legacyRoot, "antigravity-acp", "1.4.3", "agy_acp_server.par"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(legacyRoot, "antigravity-acp", "1.4.3", "localharness_external"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(legacyRoot, "antigravity-acp", "1.4.3", "meta.json"), '{"v":"1.4.3"}\n', { mode: 0o644 })
    writeFileSync(join(legacyRoot, "owned-processes", "999999.json"), JSON.stringify({
      version: 1, ownerRunId: "prev-run", harness: "devin", leaderPid: 999999, processGroupId: 999999,
      leaderStartedAt: null, leaderCommand: null, argv: ["devin", "acp"], startedAt: "2026-12-22T00:00:00.000Z",
    }), { mode: 0o644 })
    // Unrelated file & symlink outside/inside roots must never be copied
    writeFileSync(join(legacyRoot, "unrelated.txt"), "skip-me\n")
    const outsideFile = join(root, "outside-secret.txt")
    writeFileSync(outsideFile, "do-not-follow\n")
    symlinkSync(outsideFile, join(legacyRoot, "accounts", "escape-link"))

    // Simulate an interrupted prior run: target already has a newer provider-secrets.json but no receipt yet
    mkdirSync(targetRoot, { recursive: true })
    writeFileSync(join(targetRoot, "provider-secrets.json"), newerTargetSecrets, { mode: 0o600 })

    setScopedEnv("XDG_DATA_HOME", xdgData)
    setScopedEnv("XDG_CONFIG_HOME", xdgConfig)
    setScopedEnv("OPENCODE_CONFIG_DIR", undefined)
    setScopedEnv("OPENCODE_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_CONTENT", undefined)
    setScopedEnv("OPENCODE_DISABLE_PROJECT_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_PROJECT_DISABLE", undefined)
    setScopedEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "off")

    const host1 = pluginHostDouble({ directory: projectDir })
    const cleanup1 = await setupDelegation(host1.context)
    if (cleanup1) cleanups.push(cleanup1)

    // Pre-existing target file was NOT overwritten; missing files WERE copied
    expect(readFileSync(join(targetRoot, "provider-secrets.json"), "utf8")).toBe(newerTargetSecrets)
    expect(readFileSync(join(targetRoot, "accounts", "devin", "acct-1", "token.json"), "utf8")).toBe('{"tok":"abc"}\n')
    expect(readFileSync(join(targetRoot, "antigravity-acp", "1.4.3", "agy_acp_server.par"), "utf8")).toBe("#!/bin/sh\nexit 0\n")
    expect(readFileSync(join(targetRoot, "antigravity-acp", "1.4.3", "localharness_external"), "utf8")).toBe("#!/bin/sh\nexit 0\n")
    expect(readFileSync(join(targetRoot, "antigravity-acp", "1.4.3", "meta.json"), "utf8")).toBe('{"v":"1.4.3"}\n')
    expect(existsSync(join(targetRoot, "unrelated.txt"))).toBe(false)
    expect(existsSync(join(targetRoot, "accounts", "escape-link"))).toBe(false)

    // Legacy source remains 100% intact for lossless rollback
    expect(readFileSync(join(legacyRoot, "provider-secrets.json"), "utf8")).toBe(legacySecrets)
    expect(readFileSync(join(legacyRoot, "accounts", "devin", "acct-1", "token.json"), "utf8")).toBe('{"tok":"abc"}\n')
    expect(readFileSync(join(legacyRoot, "antigravity-acp", "1.4.3", "agy_acp_server.par"), "utf8")).toBe("#!/bin/sh\nexit 0\n")

    // POSIX mode verification: 0600 secrets/account/data, 0700 dirs & executable binaries (X_OK)
    if (!isWindowsPlatform(resolveCrossOsEnv().platform)) {
      expect(statSync(join(targetRoot, "accounts", "devin", "acct-1")).mode & 0o777).toBe(0o700)
      expect(statSync(join(targetRoot, "accounts", "devin", "acct-1", "token.json")).mode & 0o777).toBe(0o600)
      expect(statSync(join(targetRoot, "antigravity-acp", "1.4.3", "agy_acp_server.par")).mode & 0o777).toBe(0o700)
      expect(statSync(join(targetRoot, "antigravity-acp", "1.4.3", "localharness_external")).mode & 0o777).toBe(0o700)
      expect(statSync(join(targetRoot, "antigravity-acp", "1.4.3", "meta.json")).mode & 0o777).toBe(0o600)
      expect(() => accessSync(join(targetRoot, "antigravity-acp", "1.4.3", "agy_acp_server.par"), constants.X_OK)).not.toThrow()
      expect(() => accessSync(join(targetRoot, "antigravity-acp", "1.4.3", "localharness_external"), constants.X_OK)).not.toThrow()
    }

    // Receipt written atomically with exact schema
    const receiptPath = join(targetRoot, ".migrated-from-legacy-v1.json")
    expect(existsSync(receiptPath)).toBe(true)
    const receipt: unknown = JSON.parse(readFileSync(receiptPath, "utf8"))
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      fromPluginId: "hivemind-steward-oc-devin",
      toPluginId: "hmoc-steward-acp",
      copiedCount: 5,
      skippedExistingCount: 1,
      kvCutover: "one-time-namespace-cutover",
    })
    const receiptBeforeSecondRun = readFileSync(receiptPath, "utf8")

    // Re-running after receipt exists is a zero-mutation idempotent no-op
    writeFileSync(join(legacyRoot, "accounts", "devin", "acct-1", "added-later.json"), '{"later":true}\n')
    const host2 = pluginHostDouble({ directory: projectDir })
    const cleanup2 = await setupDelegation(host2.context)
    if (cleanup2) cleanups.push(cleanup2)
    expect(existsSync(join(targetRoot, "accounts", "devin", "acct-1", "added-later.json"))).toBe(false)
    expect(readFileSync(receiptPath, "utf8")).toBe(receiptBeforeSecondRun)
  })

  test("runPluginIdMigration streams a multi-chunk managed binary byte-identically with executable modes", async () => {
    const root = makeTempDir("hmoc-large-migrate-")
    const xdgData = join(root, "xdg-data")
    const legacyRoot = join(xdgData, "opencode", "hivemind-steward-oc-devin")
    const targetRoot = join(xdgData, "opencode", "hmoc-steward-acp")
    mkdirSync(join(legacyRoot, "antigravity-acp", "1.4.3"), { recursive: true })
    // Larger than the bounded copy chunk with a non-aligned tail to catch
    // boundary and short-write bugs in the streaming path.
    const payload = Buffer.alloc(160 * 1024 + 13)
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 3) & 0xff
    const src = join(legacyRoot, "antigravity-acp", "1.4.3", "agy_acp_server.par")
    writeFileSync(src, payload, { mode: 0o755 })

    const osEnv = resolveCrossOsEnv({ env: { XDG_DATA_HOME: xdgData, HOME: root } })
    const journal: Array<Record<string, unknown>> = []
    await runPluginIdMigration(osEnv, (entry) => { journal.push(entry) })

    const dest = join(targetRoot, "antigravity-acp", "1.4.3", "agy_acp_server.par")
    const hashOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
    expect(hashOf(readFileSync(dest))).toBe(hashOf(payload))
    if (!isWindowsPlatform(osEnv.platform)) {
      expect(statSync(dest).mode & 0o777).toBe(0o700)
    }
    expect(journal.find((entry) => entry.event === "plugin-id-migration")).toMatchObject({
      status: "migrated",
      copiedCount: 1,
    })
  }, 10_000)

  test("setupDelegation redacts home paths when the plugin-id migration rejects", async () => {
    const root = makeTempDir("hmoc-migrate-redact-")
    const homeDir = join(root, "home")
    const xdgData = join(homeDir, "xdg-data")
    const xdgConfig = join(homeDir, "xdg-config")
    const projectDir = join(root, "project")
    mkdirSync(xdgData, { recursive: true })
    mkdirSync(join(xdgConfig, "opencode"), { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    // A regular file where the data root directory must be makes the
    // migration target lstat fail with the full home path in the error.
    writeFileSync(join(xdgData, "opencode"), "not-a-directory\n")
    const journalPath = join(root, "bridge.jsonl")

    setScopedEnv("HOME", homeDir)
    setScopedEnv("XDG_DATA_HOME", xdgData)
    setScopedEnv("XDG_CONFIG_HOME", xdgConfig)
    setScopedEnv("OPENCODE_CONFIG_DIR", undefined)
    setScopedEnv("OPENCODE_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_CONTENT", undefined)
    setScopedEnv("OPENCODE_DISABLE_PROJECT_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_PROJECT_DISABLE", undefined)
    setScopedEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "off")
    setScopedEnv("ND_BRIDGE_LOG", journalPath)

    const host = pluginHostDouble({ directory: projectDir })
    const cleanup = await setupDelegation(host.context)
    if (cleanup) cleanups.push(cleanup)

    const rows = readFileSync(journalPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    const failure = rows.find((row) => row.event === "plugin-id-migration-failed")
    expect(failure).toBeDefined()
    const message = String(failure.message)
    expect(message).toContain("<HOME>")
    expect(message).not.toContain(homeDir)
  })

  test("pure plugin-id migration planner rejects unsafe paths/symlinks, enforces modes, and summarizes statuses", () => {
    const emptyPlan = planPluginIdMigration({
      legacyRootExists: false,
      existingReceipt: undefined,
      legacyEntries: [],
      existingTargetPaths: new Set(),
    })
    expect(emptyPlan.status).toBe("not-needed")
    expect(emptyPlan.shouldWriteReceipt).toBe(false)

    const plan = planPluginIdMigration({
      legacyRootExists: true,
      existingReceipt: undefined,
      managedMigrationRoots: ALL_MANAGED_MIGRATION_ROOTS,
      legacyEntries: [
        { relativePath: "provider-secrets.json", kind: "file", mode: 0o644 },
        { relativePath: "antigravity-acp/1.4.3/agy_acp_server.par", kind: "file", mode: 0o755 },
        { relativePath: "antigravity-acp/1.4.3/checksums.txt", kind: "file", mode: 0o644 },
        { relativePath: "accounts/link-dir", kind: "symlink", mode: 0o777 },
        { relativePath: "accounts/link-dir/nested.json", kind: "file", mode: 0o600 },
        { relativePath: "../escape", kind: "file", mode: 0o600 },
        { relativePath: "/etc/passwd", kind: "file", mode: 0o600 },
        { relativePath: "accounts/bad\0name", kind: "file", mode: 0o600 },
        { relativePath: "unknown-root/data.json", kind: "file", mode: 0o600 },
      ],
      existingTargetPaths: new Set(),
    })
    const withoutManagedRoots = planPluginIdMigration({
      legacyRootExists: true,
      existingReceipt: undefined,
      legacyEntries: [
        { relativePath: "provider-secrets.json", kind: "file", mode: 0o644 },
        { relativePath: "antigravity-acp/1.4.3/agy_acp_server.par", kind: "file", mode: 0o755 },
      ],
      existingTargetPaths: new Set(),
    })
    expect(withoutManagedRoots.files).toEqual([
      { relativePath: "provider-secrets.json", kind: "file", mode: 0o600 },
    ])
    expect(withoutManagedRoots.ignoredEntries).toEqual([
      "antigravity-acp/1.4.3/agy_acp_server.par",
    ])
    expect(plan.status).toBe("migrated")
    expect(plan.shouldWriteReceipt).toBe(true)
    expect(plan.files).toEqual([
      { relativePath: "antigravity-acp/1.4.3/agy_acp_server.par", kind: "file", mode: 0o700 },
      { relativePath: "antigravity-acp/1.4.3/checksums.txt", kind: "file", mode: 0o600 },
      { relativePath: "provider-secrets.json", kind: "file", mode: 0o600 },
    ])
    expect(plan.directories.map((d) => [d.relativePath, d.mode])).toEqual([
      ["antigravity-acp", 0o700],
      ["antigravity-acp/1.4.3", 0o700],
    ])
    expect(plan.ignoredEntries).toEqual([
      "../escape",
      "/etc/passwd",
      "accounts/bad\0name",
      "accounts/link-dir",
      "accounts/link-dir/nested.json",
      "unknown-root/data.json",
    ])

    const receipt = createMigrationReceipt({ migratedAt: "2026-12-23T00:00:00.000Z", copiedCount: 3, skippedExistingCount: 0 })
    const reparsed = parseMigrationReceipt(serializeMigrationReceipt(receipt))
    expect(reparsed).toEqual(receipt)
    expect(parseMigrationReceipt('{"schemaVersion":2}')).toBeUndefined()
    expect(summarizePluginIdMigration({ plan, receipt })).toEqual({
      status: "migrated",
      fromPluginId: "hivemind-steward-oc-devin",
      toPluginId: "hmoc-steward-acp",
      copiedCount: 3,
      skippedExistingCount: 0,
      failedCount: 0,
      ignoredCount: 6,
      kvCutover: "one-time-namespace-cutover",
      migratedAt: "2026-12-23T00:00:00.000Z",
    })
    expect(
      summarizePluginIdMigration({
        plan,
        actual: { copiedCount: 1, skippedExistingCount: 1, failedCount: 2 },
      }),
    ).toEqual({
      status: "partial-failure",
      fromPluginId: "hivemind-steward-oc-devin",
      toPluginId: "hmoc-steward-acp",
      copiedCount: 1,
      skippedExistingCount: 1,
      failedCount: 2,
      ignoredCount: 6,
      kvCutover: "one-time-namespace-cutover",
      migratedAt: null,
    })
  })
})

describe("setup-time legacy -hivemind-steward-oc-devin disable compat and graceful disabled UI", () => {
  test("setupDelegation skips registration and disk migration with one deprecation warning when trailing -hivemind-steward-oc-devin is active, and re-enables when later hmoc-steward-acp is present", async () => {
    const root = makeTempDir("hmoc-legacy-disable-")
    const xdgConfig = join(root, "xdg-config")
    const xdgData = join(root, "xdg-data")
    const parentDir = join(root, "workspace")
    const projectDir = join(parentDir, "repo")
    const legacyDataDir = join(xdgData, "opencode", "hivemind-steward-oc-devin")
    const targetDataDir = join(xdgData, "opencode", "hmoc-steward-acp")
    mkdirSync(join(xdgConfig, "opencode"), { recursive: true })
    mkdirSync(join(projectDir, ".opencode"), { recursive: true })
    mkdirSync(legacyDataDir, { recursive: true })
    writeFileSync(join(legacyDataDir, "provider-secrets.json"), JSON.stringify({ v: 1, entries: { k: "v" } }))

    // Parent enables via legacy tuple; project disables via legacy selector in JSONC
    writeFileSync(
      join(parentDir, "opencode.json"),
      JSON.stringify({ plugin: [["hivemind-steward-oc-devin", {}]] }),
    )
    writeFileSync(
      join(projectDir, "opencode.jsonc"),
      '// trailing comma JSONC\n{ "plugins": ["-hivemind-steward-oc-devin",], }\n',
    )

    setScopedEnv("XDG_CONFIG_HOME", xdgConfig)
    setScopedEnv("XDG_DATA_HOME", xdgData)
    setScopedEnv("OPENCODE_CONFIG_DIR", undefined)
    setScopedEnv("OPENCODE_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_CONTENT", undefined)
    setScopedEnv("OPENCODE_DISABLE_PROJECT_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_PROJECT_DISABLE", undefined)
    setScopedEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "off")

    const warns: string[] = []
    const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warns.push(args.map((a) => String(a)).join(" "))
    })
    cleanups.push(() => warnSpy.mockRestore())

    const hostDisabled = pluginHostDouble({ directory: projectDir })
    const cleanupDisabled = await setupDelegation(hostDisabled.context)
    if (cleanupDisabled) cleanups.push(cleanupDisabled)

    expect(hostDisabled.languages.size).toBe(0)
    expect(hostDisabled.rpcRegistrations.size).toBe(0)
    expect(existsSync(targetDataDir)).toBe(false)
    const migrationWarns = warns.filter((line) => line.includes('Update "-hivemind-steward-oc-devin" to "-hmoc-steward-acp"'))
    expect(migrationWarns).toHaveLength(1)

    // Re-enabling in higher-priority .opencode/opencode.json restores registration and runs migration
    writeFileSync(join(projectDir, ".opencode", "opencode.json"), JSON.stringify({ plugins: ["hmoc-steward-acp"] }))
    const hostReenabled = pluginHostDouble({ directory: projectDir })
    const cleanupReenabled = await setupDelegation(hostReenabled.context)
    if (cleanupReenabled) cleanups.push(cleanupReenabled)

    expect(hostReenabled.languages.size).toBeGreaterThan(0)
    expect(hostReenabled.rpcRegistrations.size).toBeGreaterThan(0)
    expect(existsSync(join(targetDataDir, "provider-secrets.json"))).toBe(true)

    // Arbitrary local directory whose package.json names hmoc-steward-acp also re-enables after -hivemind-steward-oc-devin
    const customDir = join(root, "custom-plugin-build")
    mkdirSync(customDir, { recursive: true })
    writeFileSync(join(customDir, "package.json"), JSON.stringify({ name: "hmoc-steward-acp", version: "0.8.1" }))
    writeFileSync(join(projectDir, ".opencode", "opencode.json"), JSON.stringify({ plugins: ["-hivemind-steward-oc-devin", customDir] }))
    const hostLocalReenabled = pluginHostDouble({ directory: projectDir })
    const cleanupLocal = await setupDelegation(hostLocalReenabled.context)
    if (cleanupLocal) cleanups.push(cleanupLocal)
    expect(hostLocalReenabled.languages.size).toBeGreaterThan(0)
  })

  test("pure legacy-disable evaluator matches exact OpenCode v2.6.6 config layer order, json/jsonc, legacy plugin tuples, wildcards, and project-config disable flags", () => {
    const osEnv = resolveCrossOsEnv({
      platform: "linux",
      arch: "x64",
      env: {
        HOME: "/home/dev",
        OPENCODE_CONFIG_DIR: "/home/dev/.custom-oc",
        OPENCODE_CONFIG: "/etc/opencode/explicit.json",
        OPENCODE_CONFIG_CONTENT: '{"plugins":["hmoc-steward-acp"]}',
      },
    })
    const planned = planLegacyDisableConfigSources({ cwd: "/home/dev/work/app", osEnv })
    expect(planned.map((s) => `${s.layer}:${s.path}`)).toEqual([
      "global:/home/dev/.custom-oc/opencode.json",
      "global:/home/dev/.custom-oc/opencode.jsonc",
      "explicit:/etc/opencode/explicit.json",
      "direct:/opencode.json",
      "direct:/opencode.jsonc",
      "direct:/home/opencode.json",
      "direct:/home/opencode.jsonc",
      "direct:/home/dev/opencode.json",
      "direct:/home/dev/opencode.jsonc",
      "direct:/home/dev/work/opencode.json",
      "direct:/home/dev/work/opencode.jsonc",
      "direct:/home/dev/work/app/opencode.json",
      "direct:/home/dev/work/app/opencode.jsonc",
      "project:/.opencode/opencode.json",
      "project:/.opencode/opencode.jsonc",
      "project:/home/.opencode/opencode.json",
      "project:/home/.opencode/opencode.jsonc",
      "project:/home/dev/.opencode/opencode.json",
      "project:/home/dev/.opencode/opencode.jsonc",
      "project:/home/dev/work/.opencode/opencode.json",
      "project:/home/dev/work/.opencode/opencode.jsonc",
      "project:/home/dev/work/app/.opencode/opencode.json",
      "project:/home/dev/work/app/.opencode/opencode.jsonc",
      "content:OPENCODE_CONFIG_CONTENT",
    ])

    // OPENCODE_DISABLE_PROJECT_CONFIG=1 skips direct and project layers while keeping global, explicit, and content
    const disabledProjPlan = planLegacyDisableConfigSources({
      cwd: "/home/dev/work/app",
      osEnv: resolveCrossOsEnv({
        platform: "linux",
        arch: "x64",
        env: {
          HOME: "/home/dev",
          OPENCODE_CONFIG_DIR: "/home/dev/.custom-oc",
          OPENCODE_CONFIG: "/etc/opencode/explicit.json",
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          OPENCODE_CONFIG_CONTENT: '{"plugins":["-hivemind-steward-oc-devin"]}',
        },
      }),
    })
    expect(disabledProjPlan.map((s) => s.layer)).toEqual(["global", "global", "explicit", "content"])

    // OPENCODE_CONFIG_PROJECT_DISABLE=true also skips direct & project layers; global dir is excluded when cwd is inside it
    const disabledProjPlan2 = planLegacyDisableConfigSources({
      cwd: "/home/dev/.custom-oc/sub",
      osEnv: resolveCrossOsEnv({
        platform: "linux",
        arch: "x64",
        env: { HOME: "/home/dev", OPENCODE_CONFIG_DIR: "/home/dev/.custom-oc" },
      }),
    })
    expect(disabledProjPlan2.some((s) => s.layer === "direct" && s.path === "/home/dev/.custom-oc/opencode.json")).toBe(false)
    expect(disabledProjPlan2.some((s) => s.layer === "direct" && s.path === "/home/dev/.custom-oc/sub/opencode.json")).toBe(true)

    // Within one document, legacy `plugin` runs before `plugins`; exact `-hivemind-steward-oc-devin` disables
    const docDisable = evaluateLegacyDisable([
      {
        layer: "direct",
        path: "/repo/opencode.json",
        text: JSON.stringify({ plugin: [["hmoc-steward-acp@0.8.1", {}]], plugins: ["-hivemind-steward-oc-devin"] }),
      },
    ])
    expect(docDisable).toMatchObject({
      disabled: true,
      reason: "legacy-selector",
      selector: "-hivemind-steward-oc-devin",
      layer: "direct",
      sourcePath: "/repo/opencode.json",
    })
    if (docDisable.disabled) {
      expect(docDisable.warning).toContain('Update "-hivemind-steward-oc-devin" to "-hmoc-steward-acp"')
    }
    // OpenCode v2.6.6 PluginSupervisor `.*` matches `<prefix>.` (with trailing dot), NOT bare legacy ID
    expect(
      evaluateLegacyDisable([
        {
          layer: "direct",
          path: "/repo/opencode.json",
          text: JSON.stringify({ plugins: ["-hivemind-steward-oc-devin.*"] }),
        },
      ]),
    ).toEqual({ disabled: false })

    // Later `plugins` entry overrides earlier `plugin` disable; later layer overrides earlier layer
    expect(
      evaluateLegacyDisable([
        { layer: "direct", path: "/repo/opencode.json", text: JSON.stringify({ plugin: ["-hivemind-steward-oc-devin"], plugins: ["*"] }) },
      ]),
    ).toEqual({ disabled: false })
    expect(
      evaluateLegacyDisable([
        { layer: "global", path: "/g/opencode.json", text: JSON.stringify({ plugins: ["-hivemind-steward-oc-devin"] }) },
        { layer: "content", path: "OPENCODE_CONFIG_CONTENT", text: JSON.stringify({ plugins: [{ package: "github:shynlee04/hmoc-steward-acp" }] }) },
      ]),
    ).toEqual({ disabled: false })
    expect(
      evaluateLegacyDisable([
        { layer: "direct", path: "/repo/opencode.json", text: JSON.stringify({ plugins: ["hmoc-steward-acp"] }) },
        { layer: "direct", path: "/repo/opencode.jsonc", text: '{ "plugins": ["-hivemind-steward-oc-devin",] }' },
      ]),
    ).toMatchObject({ disabled: true, reason: "legacy-selector", sourcePath: "/repo/opencode.jsonc" })

    // Canonical disable selectors (-hmoc-steward-acp, -*) report canonical-selector with no legacy deprecation warning
    expect(
      evaluateLegacyDisable([
        { layer: "direct", path: "/repo/opencode.json", text: JSON.stringify({ plugins: ["-hmoc-steward-acp"] }) },
      ]),
    ).toEqual({
      disabled: true,
      reason: "canonical-selector",
      selector: "-hmoc-steward-acp",
      layer: "direct",
      sourcePath: "/repo/opencode.json",
      warning: undefined,
    })
    expect(
      evaluateLegacyDisable([
        { layer: "direct", path: "/repo/opencode.json", text: JSON.stringify({ plugins: ["-*"] }) },
      ]),
    ).toEqual({
      disabled: true,
      reason: "canonical-selector",
      selector: "-*",
      layer: "direct",
      sourcePath: "/repo/opencode.json",
      warning: undefined,
    })
  })

  test("TUI and GUI render graceful disabled/unavailable UI without throwing when hmoc-steward.providers RPC is absent", async () => {
    // TUI with missing RPC client
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-disabled", {
          client: {},
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })

    await tick(rendered)
    const disposeTui = await tuiPlugin.setup(ctxHost!.context)
    if (typeof disposeTui === "function") cleanups.push(disposeTui)
    ctxHost!.dispatch("steward.acp.harnesses")
    const out = await untilFrame(rendered, (f) => f.includes("ACP Harnesses unavailable"))
    expect(out).toContain("ACP Harnesses unavailable")

    // TUI when server plugin is disabled so RPC throws unavailable
    let ctxHostErr: ReturnType<typeof createTestContext> | undefined
    const renderedErr = await testRender(
      () => {
        ctxHostErr = createTestContext(useRenderer(), "/tmp/tui-disabled-err", {
          client: {
            rpc: () => ({
              "providers.list": async () => {
                throw new Error("RPC plugin hmoc-steward.providers not registered")
              },
              events: { on: () => () => {} },
            }),
          },
        })
        return ctxHostErr.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!renderedErr.renderer.isDestroyed) renderedErr.renderer.destroy() })

    await tick(renderedErr)
    const disposeTuiErr = await tuiPlugin.setup(ctxHostErr!.context)
    if (typeof disposeTuiErr === "function") cleanups.push(disposeTuiErr)
    ctxHostErr!.dispatch("steward.acp.harnesses")
    const outErr = await untilFrame(renderedErr, (f) => f.includes("ACP Harnesses unavailable"))
    expect(outErr).toContain("ACP Harnesses unavailable")
    expect(outErr).toContain("not registered")

    // Psychoscript GUI renders cleanly without crashing when RPC throws, returns 404, or Server service is absent
    const gui = mountPsychoscriptGui({
      rpc: {
        "providers.list": async () => {
          throw new Error("RPC plugin hmoc-steward.providers not registered")
        },
      },
    })
    gui.render()
    await gui.flush()
    const guiText = nodeText(gui.render())
    expect(guiText).toContain("not registered")

    const guiNoServer = mountPsychoscriptGui({ withServer: false })
    guiNoServer.render()
    await guiNoServer.flush()
    const guiNoServerText = nodeText(guiNoServer.render())
    expect(guiNoServerText).toContain("ACP harness RPC is unavailable in this window. Provider management is disabled.")

    const gui404 = mountPsychoscriptGui({ rpc: {} })
    gui404.render()
    await gui404.flush()
    const gui404Text = nodeText(gui404.render())
    expect(gui404Text).toContain("Error:")
    expect(gui404Text).toContain("missing mock RPC method providers.list")
  })

  test("Pass 1 regressions: malformed file:// URIs, non-path specs, strict tuples, Windows drive-relative resolve, and unnormalized OPENCODE_CONFIG_DIR", () => {
    // Malformed file:// URIs never throw and never re-enable after legacy disable
    for (const badSpec of [
      "file://example.com/hmoc-steward-acp",
      "file://%ZZ",
      "file:/relative/hmoc-steward-acp",
      "file:///tmp/hmoc-steward-acp?query=1",
      "@other/hmoc-steward-acp",
      "github:untrusted/hmoc-steward-acp",
      "~otheruser/hmoc-steward-acp",
      "~/hmoc-steward-acp",
      "//server/share/hmoc-steward-acp",
      "\\\\server\\share\\hmoc-steward-acp",
      "./bad\u0000hmoc-steward-acp",
    ]) {
      expect(
        evaluateLegacyDisable(
          [
            {
              layer: "direct",
              path: "/repo/opencode.json",
              text: JSON.stringify({ plugins: ["-hivemind-steward-oc-devin", badSpec] }),
            },
          ],
          { platform: "linux", cwd: "/repo" },
        ),
        `spec ${JSON.stringify(badSpec)} must not re-enable or throw`,
      ).toMatchObject({ disabled: true, reason: "legacy-selector" })
    }

    // Legacy plugin tuples require exact [nonEmptyString, plainRecord] length === 2
    for (const badTuple of [
      ["hmoc-steward-acp"],
      ["hmoc-steward-acp", {}, "extra"],
      ["hmoc-steward-acp", null],
      ["hmoc-steward-acp", "not-an-object"],
    ]) {
      expect(
        evaluateLegacyDisable([
          {
            layer: "direct",
            path: "/repo/opencode.json",
            text: JSON.stringify({ plugin: ["-hivemind-steward-oc-devin", badTuple] }),
          },
        ]),
      ).toMatchObject({ disabled: true, reason: "legacy-selector" })
    }

    // Windows drive-relative explicit OPENCODE_CONFIG preserves drive letter via path.win32.resolve
    const winPlan = planLegacyDisableConfigSources({
      cwd: "C:\\work\\app",
      osEnv: resolveCrossOsEnv({
        platform: "win32",
        arch: "x64",
        env: {
          USERPROFILE: "C:\\Users\\dev",
          OPENCODE_CONFIG: "\\etc\\explicit.json",
          OPENCODE_CONFIG_DIR: "C:\\work\\..\\Users\\dev\\.config\\opencode\\",
        },
      }),
    })
    expect(winPlan.find((s) => s.layer === "explicit")).toEqual({
      layer: "explicit",
      kind: "file",
      path: "C:\\etc\\explicit.json",
    })
    // Unnormalized OPENCODE_CONFIG_DIR must not re-enter the direct project walk
    const relGlobalPlan = planLegacyDisableConfigSources({
      cwd: "/home/dev/work/app",
      osEnv: resolveCrossOsEnv({
        platform: "linux",
        arch: "x64",
        env: { HOME: "/home/dev", OPENCODE_CONFIG_DIR: "../.oc-global/" },
      }),
    })
    expect(relGlobalPlan.find((s) => s.layer === "global")?.path).toBe("/home/dev/work/.oc-global/opencode.json")
    expect(relGlobalPlan.some((s) => s.layer === "direct" && s.path === "/home/dev/work/.oc-global/opencode.json")).toBe(false)
  })

  test("Pass 1 regressions: canonical -* with third-party fork does not self-disable, and cross-layer ./plugin resolves per layer with bounded no-follow package.json reads", async () => {
    const root = makeTempDir("hmoc-cross-layer-")
    const xdgConfig = join(root, "xdg-config")
    const xdgData = join(root, "xdg-data")
    const parentDir = join(root, "workspace")
    const childDir = join(parentDir, "child")
    const journalPath = join(root, "bridge.jsonl")
    mkdirSync(join(xdgConfig, "opencode"), { recursive: true })
    mkdirSync(childDir, { recursive: true })

    setScopedEnv("XDG_CONFIG_HOME", xdgConfig)
    setScopedEnv("XDG_DATA_HOME", xdgData)
    setScopedEnv("OPENCODE_CONFIG_DIR", undefined)
    setScopedEnv("OPENCODE_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_CONTENT", undefined)
    setScopedEnv("OPENCODE_DISABLE_PROJECT_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_PROJECT_DISABLE", undefined)
    setScopedEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "off")
    setScopedEnv("ND_BRIDGE_LOG", journalPath)

    // 1. Canonical selector ["-*", "github:fork/custom-steward"] must NOT self-disable setupDelegation
    writeFileSync(join(childDir, "opencode.json"), JSON.stringify({ plugins: ["-*", "github:fork/custom-steward"] }))
    const forkHost = pluginHostDouble({ directory: childDir })
    const forkCleanup = await setupDelegation(forkHost.context)
    if (forkCleanup) cleanups.push(forkCleanup)
    expect(forkHost.languages.size).toBeGreaterThan(0)
    expect(forkHost.rpcRegistrations.size).toBeGreaterThan(0)

    // 2. False-reenable collision: parent ./plugin is Steward, child has -hivemind-steward-oc-devin + non-Steward ./plugin
    mkdirSync(join(parentDir, "plugin"), { recursive: true })
    mkdirSync(join(childDir, "plugin"), { recursive: true })
    writeFileSync(join(parentDir, "plugin", "package.json"), JSON.stringify({ name: "hmoc-steward-acp" }))
    writeFileSync(join(childDir, "plugin", "package.json"), JSON.stringify({ name: "unrelated-plugin" }))
    writeFileSync(join(parentDir, "opencode.json"), JSON.stringify({ plugins: ["./plugin"] }))
    writeFileSync(join(childDir, "opencode.json"), JSON.stringify({ plugins: ["-hivemind-steward-oc-devin", "./plugin"] }))
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    cleanups.push(() => warnSpy.mockRestore())

    const hostStillDisabled = pluginHostDouble({ directory: childDir })
    const cStillDisabled = await setupDelegation(hostStillDisabled.context)
    if (cStillDisabled) cleanups.push(cStillDisabled)
    expect(hostStillDisabled.languages.size).toBe(0)

    // 3. False-disable collision: flip so parent ./plugin is unrelated and child ./plugin is Steward
    writeFileSync(join(parentDir, "plugin", "package.json"), JSON.stringify({ name: "unrelated-plugin" }))
    writeFileSync(join(childDir, "plugin", "package.json"), JSON.stringify({ name: "hmoc-steward-acp" }))
    const hostReenabled = pluginHostDouble({ directory: childDir })
    const cReenabled = await setupDelegation(hostReenabled.context)
    if (cReenabled) cleanups.push(cReenabled)
    expect(hostReenabled.languages.size).toBeGreaterThan(0)

    // 4. Authoritative non-Steward package.json inside a directory named ./hmoc-steward-acp must NOT fall through to basename heuristic
    mkdirSync(join(childDir, "hmoc-steward-acp"), { recursive: true })
    writeFileSync(join(childDir, "hmoc-steward-acp", "package.json"), JSON.stringify({ name: "impostor-plugin" }))
    writeFileSync(join(childDir, "opencode.json"), JSON.stringify({ plugins: ["-hivemind-steward-oc-devin", "./hmoc-steward-acp"] }))
    const hostImpostor = pluginHostDouble({ directory: childDir })
    const cImpostor = await setupDelegation(hostImpostor.context)
    if (cImpostor) cleanups.push(cImpostor)
    expect(hostImpostor.languages.size).toBe(0)

    // 5. Symlinked or >256 KiB package.json is rejected by readRegularFileNoFollow
    const outsidePkg = join(root, "outside-pkg.json")
    writeFileSync(outsidePkg, JSON.stringify({ name: "hmoc-steward-acp" }))
    const symlinkPluginDir = join(childDir, "sym-plugin")
    mkdirSync(symlinkPluginDir, { recursive: true })
    symlinkSync(outsidePkg, join(symlinkPluginDir, "package.json"))
    const bigPluginDir = join(childDir, "big-plugin")
    mkdirSync(bigPluginDir, { recursive: true })
    writeFileSync(
      join(bigPluginDir, "package.json"),
      JSON.stringify({ name: "hmoc-steward-acp", pad: "x".repeat(300 * 1024) }),
    )
    writeFileSync(
      join(childDir, "opencode.json"),
      JSON.stringify({ plugins: ["-hivemind-steward-oc-devin", "./sym-plugin", "./big-plugin"] }),
    )
    const hostRejectedPkg = pluginHostDouble({ directory: childDir })
    const cRejectedPkg = await setupDelegation(hostRejectedPkg.context)
    if (cRejectedPkg) cleanups.push(cRejectedPkg)
    expect(hostRejectedPkg.languages.size).toBe(0)

    // 6. Malformed JSONC layer is journaled and does not crash setupDelegation
    writeFileSync(join(childDir, "opencode.jsonc"), "{ not valid jsonc")
    writeFileSync(join(childDir, "opencode.json"), JSON.stringify({ plugins: ["hmoc-steward-acp"] }))
    const hostMalformed = pluginHostDouble({ directory: childDir })
    const cMalformed = await setupDelegation(hostMalformed.context)
    if (cMalformed) cleanups.push(cMalformed)
    expect(hostMalformed.languages.size).toBeGreaterThan(0)
    const journalLines = readFileSync(journalPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(journalLines.some((row) => row.event === "legacy-disable-malformed-config")).toBe(true)
  })

  test("Pass 1 regressions: target-dir & target-subdir symlink refusal, mismatched receipt walk, partial-failure counts, and two-pass blockedPrefixes", async () => {
    // Two-pass blockedPrefixes blocks descendant even when symlink entry appears AFTER descendant in input
    const unsortedPlan = planPluginIdMigration({
      legacyRootExists: true,
      existingReceipt: undefined,
      legacyEntries: [
        { relativePath: "accounts/sub/nested.json", kind: "file", mode: 0o600 },
        { relativePath: "accounts/sub", kind: "symlink", mode: 0o777 },
      ],
      existingTargetPaths: new Set(),
    })
    expect(unsortedPlan.files).toEqual([])
    expect(unsortedPlan.ignoredEntries).toEqual(["accounts/sub", "accounts/sub/nested.json"])

    // Case A: targetDir itself is a symlink -> migration refuses and writes zero files outside
    const rootA = makeTempDir("hmoc-target-symlink-")
    const xdgDataA = join(rootA, "xdg-data")
    const xdgConfigA = join(rootA, "xdg-config")
    const projectA = join(rootA, "project")
    const externalSinkA = join(rootA, "external-sink")
    const journalA = join(rootA, "bridge-a.jsonl")
    const legacyA = join(xdgDataA, "opencode", "hivemind-steward-oc-devin")
    const targetA = join(xdgDataA, "opencode", "hmoc-steward-acp")
    mkdirSync(legacyA, { recursive: true })
    mkdirSync(join(xdgConfigA, "opencode"), { recursive: true })
    mkdirSync(projectA, { recursive: true })
    mkdirSync(externalSinkA, { recursive: true })
    writeFileSync(join(legacyA, "provider-secrets.json"), '{"v":1,"entries":{"k":"secret"}}\n')
    symlinkSync(externalSinkA, targetA)

    setScopedEnv("XDG_DATA_HOME", xdgDataA)
    setScopedEnv("XDG_CONFIG_HOME", xdgConfigA)
    setScopedEnv("OPENCODE_CONFIG_DIR", undefined)
    setScopedEnv("OPENCODE_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_CONTENT", undefined)
    setScopedEnv("OPENCODE_DISABLE_PROJECT_CONFIG", undefined)
    setScopedEnv("OPENCODE_CONFIG_PROJECT_DISABLE", undefined)
    setScopedEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "off")
    setScopedEnv("ND_BRIDGE_LOG", journalA)

    const hostA = pluginHostDouble({ directory: projectA })
    const cleanupA = await setupDelegation(hostA.context)
    if (cleanupA) cleanups.push(cleanupA)
    expect(existsSync(join(externalSinkA, "provider-secrets.json"))).toBe(false)
    expect(existsSync(join(externalSinkA, ".migrated-from-legacy-v1.json"))).toBe(false)
    const rowsA = readFileSync(journalA, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(rowsA.some((row) => row.event === "plugin-id-migration-refused")).toBe(true)

    // Case B: targetDir/accounts is a symlink pointing outside -> blocks accounts/*, still copies provider-secrets.json,
    // writes NO receipt, journals per-entry errors and partial-failure with actual counts!
    const rootB = makeTempDir("hmoc-subdir-symlink-")
    const xdgDataB = join(rootB, "xdg-data")
    const xdgConfigB = join(rootB, "xdg-config")
    const projectB = join(rootB, "project")
    const externalSinkB = join(rootB, "external-accounts")
    const journalB = join(rootB, "bridge-b.jsonl")
    const legacyB = join(xdgDataB, "opencode", "hivemind-steward-oc-devin")
    const targetB = join(xdgDataB, "opencode", "hmoc-steward-acp")
    mkdirSync(join(legacyB, "accounts", "devin"), { recursive: true })
    mkdirSync(join(xdgConfigB, "opencode"), { recursive: true })
    mkdirSync(projectB, { recursive: true })
    mkdirSync(targetB, { recursive: true })
    mkdirSync(externalSinkB, { recursive: true })
    writeFileSync(join(legacyB, "provider-secrets.json"), '{"v":1,"entries":{"ok":"1"}}\n')
    writeFileSync(join(legacyB, "accounts", "devin", "token.json"), '{"tok":"secret"}\n')
    symlinkSync(externalSinkB, join(targetB, "accounts"))

    setScopedEnv("XDG_DATA_HOME", xdgDataB)
    setScopedEnv("XDG_CONFIG_HOME", xdgConfigB)
    setScopedEnv("ND_BRIDGE_LOG", journalB)

    const hostB = pluginHostDouble({ directory: projectB })
    const cleanupB = await setupDelegation(hostB.context)
    if (cleanupB) cleanups.push(cleanupB)
    expect(existsSync(join(externalSinkB, "devin", "token.json"))).toBe(false)
    expect(existsSync(join(targetB, "provider-secrets.json"))).toBe(true)
    expect(existsSync(join(targetB, ".migrated-from-legacy-v1.json"))).toBe(false)
    const rowsB = readFileSync(journalB, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(rowsB.some((row) => row.event === "plugin-id-migration-entry-error")).toBe(true)
    const summaryB = rowsB.find((row) => row.event === "plugin-id-migration")
    expect(summaryB).toMatchObject({
      status: "partial-failure",
      copiedCount: 1,
      skippedExistingCount: 0,
      migratedAt: null,
    })
    expect(summaryB.failedCount).toBeGreaterThanOrEqual(1)

    // Case C: mismatched-ID receipt does NOT suppress migration
    const rootC = makeTempDir("hmoc-mismatch-receipt-")
    const xdgDataC = join(rootC, "xdg-data")
    const xdgConfigC = join(rootC, "xdg-config")
    const projectC = join(rootC, "project")
    const legacyC = join(xdgDataC, "opencode", "hivemind-steward-oc-devin")
    const targetC = join(xdgDataC, "opencode", "hmoc-steward-acp")
    mkdirSync(legacyC, { recursive: true })
    mkdirSync(join(xdgConfigC, "opencode"), { recursive: true })
    mkdirSync(projectC, { recursive: true })
    mkdirSync(targetC, { recursive: true })
    writeFileSync(join(legacyC, "provider-secrets.json"), '{"v":1,"entries":{"migrated":"yes"}}\n')
    writeFileSync(
      join(targetC, ".migrated-from-legacy-v1.json"),
      serializeMigrationReceipt(
        createMigrationReceipt({
          fromPluginId: "unrelated-other-plugin",
          toPluginId: "hmoc-steward-acp",
          migratedAt: "2026-01-01T00:00:00.000Z",
          copiedCount: 0,
          skippedExistingCount: 0,
        }),
      ),
    )

    setScopedEnv("XDG_DATA_HOME", xdgDataC)
    setScopedEnv("XDG_CONFIG_HOME", xdgConfigC)
    setScopedEnv("ND_BRIDGE_LOG", undefined)

    const hostC = pluginHostDouble({ directory: projectC })
    const cleanupC = await setupDelegation(hostC.context)
    if (cleanupC) cleanups.push(cleanupC)
    expect(readFileSync(join(targetC, "provider-secrets.json"), "utf8")).toBe('{"v":1,"entries":{"migrated":"yes"}}\n')
    const receiptC = parseMigrationReceipt(readFileSync(join(targetC, ".migrated-from-legacy-v1.json"), "utf8"))
    expect(receiptC?.fromPluginId).toBe("hivemind-steward-oc-devin")
    expect(receiptC?.copiedCount).toBe(1)

    // Case D: concurrent runPluginIdMigration calls on the same targetDir serialize cleanly and never clobber existing files
    const rootD = makeTempDir("hmoc-concurrent-mig-")
    const xdgDataD = join(rootD, "xdg-data")
    const legacyD = join(xdgDataD, "opencode", "hivemind-steward-oc-devin")
    const targetD = join(xdgDataD, "opencode", "hmoc-steward-acp")
    mkdirSync(join(legacyD, "accounts", "devin"), { recursive: true })
    mkdirSync(targetD, { recursive: true })
    writeFileSync(join(legacyD, "provider-secrets.json"), '{"v":1,"entries":{"legacy":"1"}}\n')
    writeFileSync(join(legacyD, "accounts", "devin", "acct.json"), '{"id":"acct"}\n')
    const outsideSourceD = join(rootD, "outside-src.json")
    writeFileSync(outsideSourceD, '{"secret":"do-not-read"}\n')
    symlinkSync(outsideSourceD, join(legacyD, "accounts", "devin", "src-link.json"))
    // Pre-existing file at target must NEVER be clobbered even under concurrent migrations
    writeFileSync(join(targetD, "provider-secrets.json"), '{"v":1,"entries":{"existing":"keep"}}\n')

    const osEnvD = resolveCrossOsEnv({ env: { XDG_DATA_HOME: xdgDataD, HOME: rootD } })
    const journalsD: Array<Record<string, unknown>> = []
    await Promise.all([
      runPluginIdMigration(osEnvD, (entry) => { journalsD.push(entry) }),
      runPluginIdMigration(osEnvD, (entry) => { journalsD.push(entry) }),
      runPluginIdMigration(osEnvD, (entry) => { journalsD.push(entry) }),
    ])
    expect(readFileSync(join(targetD, "provider-secrets.json"), "utf8")).toBe('{"v":1,"entries":{"existing":"keep"}}\n')
    expect(readFileSync(join(targetD, "accounts", "devin", "acct.json"), "utf8")).toBe('{"id":"acct"}\n')
    expect(existsSync(join(targetD, "accounts", "devin", "src-link.json"))).toBe(false)
    const receiptD = parseMigrationReceipt(readFileSync(join(targetD, ".migrated-from-legacy-v1.json"), "utf8"))
    expect(receiptD).toMatchObject({
      fromPluginId: "hivemind-steward-oc-devin",
      toPluginId: "hmoc-steward-acp",
      copiedCount: 1,
      skippedExistingCount: 1,
    })
    const statusesD = journalsD.filter((e) => e.event === "plugin-id-migration").map((e) => e.status)
    expect(statusesD).toEqual(["partial-retry", "already-migrated", "already-migrated"])
  })
})

describe("provider picker", () => {
  test("the five active providers keep their product names without a delegation suffix", () => {
    expect(Object.fromEntries(REGISTERED_PROFILES.map(profile => [profile.id, profile.copy.providerName]))).toEqual({
      devin: "Devin",
      antigravity: "Antigravity",
      "claude-acp": "Claude Agent ACP",
      cursor: "Cursor / Grok Build",
      "github-copilot": "GitHub Copilot",
    })
  })

  const scope = {
    harness: "github-copilot",
    acpBinary: { path: "/fake/copilot", version: "1.0.0" },
    authEpoch: 1,
    cwd: "/fake/project",
  }
  const observedAt = "2026-12-21T00:00:00.000Z"
  const catalog = (models: string[]): CatalogEvidence => ({
    v: 1, ...scope, observedAt, models, sessionAuthVerified: true,
    updates: [{
      ...scope, observedAt, source: "session/new", foreignSessionID: "fixture", sessionAuthVerified: true,
      ...(models.length ? { model: { choices: models, current: models[0] } } : {}),
    }],
  })
  const inventory = (seed?: CatalogEvidence, enabled = true) => createCatalogPublisher({
    profile: githubCopilotProfile,
    catalog: { seed, scope: () => scope },
    enabled: () => enabled,
    provider: () => undefined,
    journalDrift: () => {},
  }).inventory()

  test("the sole default route remains selectable before discovery and after a verified empty catalog", () => {
    const unseen = inventory()
    expect(unseen).toHaveLength(1)
    expect(unseen[0]).toMatchObject({ id: "nd-delegate", name: "Foreign-default route", status: "active", enabled: true })
    const empty = inventory(catalog([]))
    expect(empty).toHaveLength(1)
    expect(empty[0]).toMatchObject({ id: "nd-delegate", name: "Auto / Account default", status: "active", enabled: true })
  })

  test("a concrete alternative deprecates the default without disabling saved references", () => {
    const seed = catalog(["fixture-model"])
    const rows = inventory(seed)
    expect(rows.find(row => row.id === "fixture-model")).toMatchObject({ status: "active", enabled: true })
    expect(rows.find(row => row.id === "nd-delegate")).toMatchObject({
      name: "Foreign-default route",
      status: "deprecated",
      enabled: true,
      capabilities: { tools: true },
    })
  })

  test("disabling the provider deprecates every row without removing it", () => {
    const sole = inventory(catalog([]), false)
    expect(sole).toHaveLength(1)
    expect(sole[0]).toMatchObject({ name: "Auto / Account default", status: "deprecated", enabled: false })
    const unseen = inventory(undefined, false)
    expect(unseen).toHaveLength(1)
    expect(unseen[0]).toMatchObject({ name: "Foreign-default route", status: "deprecated", enabled: false })
    const concrete = inventory(catalog(["fixture-model"]), false)
    expect(concrete).toHaveLength(2)
    for (const row of concrete) expect(row).toMatchObject({ status: "deprecated", enabled: false })
  })
})
