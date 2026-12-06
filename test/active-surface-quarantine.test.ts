import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"

const ROOT = join(import.meta.dirname, "..")
const HAS_LEGACY = existsSync(join(ROOT, "legacy"))

const movedSources = [
  "legacy/surfaces/setup-doctor/settings-page.tsx",
  "legacy/surfaces/setup-doctor/settings-contract.ts",
  "legacy/surfaces/setup-doctor/settings-rpc.ts",
  "legacy/surfaces/setup-doctor/hivemind-doctor.ts",
  "legacy/surfaces/setup-doctor/setup-steps.ts",
  "legacy/surfaces/setup-doctor/setup-probe.ts",
  "legacy/surfaces/setup-doctor/setup-tool-registration.ts",
  "legacy/surfaces/setup-doctor/settings-doc.ts",
  "legacy/surfaces/setup-doctor/settings-setup.ts",
  "legacy/surfaces/setup-doctor/harness-install.ts",
  "legacy/surfaces/setup-doctor/host-detect.ts",
  "legacy/surfaces/custom-delegation/delegate-tool.ts",
  "legacy/surfaces/custom-delegation/delegate-config.ts",
  "legacy/surfaces/custom-delegation/delegate-selector.ts",
  "legacy/surfaces/custom-delegation/child-inventory.ts",
  "legacy/surfaces/custom-delegation/child-work-state.ts",
  "legacy/surfaces/custom-delegation/host-agent-child.ts",
  "legacy/surfaces/legacy-policy/creation-slots.ts",
  "legacy/surfaces/legacy-policy/native-creation-slot.ts",
  "legacy/surfaces/legacy-policy/admission-ledger.ts",
  "legacy/surfaces/legacy-policy/native-consent.ts",
  "legacy/surfaces/legacy-policy/permission-envelope.mjs",
  "legacy/surfaces/legacy-policy/permission-envelope.d.mts",
  "legacy/surfaces/legacy-policy/permission-envelope.ts",
  "legacy/surfaces/legacy-policy/retired-policy.ts",
]

const activeSources = [
  "src/settings-page.tsx",
  "src/settings-contract.ts",
  "src/settings-rpc.ts",
  "src/delegation/hivemind-doctor.ts",
  "src/delegation/setup-steps.ts",
  "src/delegation/setup-probe.ts",
  "src/delegation/setup-tool-registration.ts",
  "src/delegation/settings-doc.ts",
  "src/delegation/settings-setup.ts",
  "src/delegation/harness-install.ts",
  "src/delegation/host-detect.ts",
  "src/delegation/delegate-tool.ts",
  "src/delegation/delegate-config.ts",
  "src/delegation/delegate-selector.ts",
  "src/delegation/child-inventory.ts",
  "src/delegation/child-work-state.ts",
  "src/delegation/host-agent-child.ts",
  "src/creation-slots.ts",
  "src/delegation/native-creation-slot.ts",
  "src/delegation/admission-ledger.ts",
  "src/delegation/native-consent.ts",
  "src/permission-envelope.mjs",
  "src/permission-envelope.d.mts",
  "src/delegation/permission-envelope.ts",
  "src/retired-policy.ts",
]

const movedTests = [
  "legacy/tests/delegate-setup.test.ts",
  "legacy/tests/hivemind-doctor.test.ts",
  "legacy/tests/host-detect.test.ts",
  "legacy/tests/setup-probe.test.ts",
  "legacy/tests/setup-steps.test.ts",
  "legacy/tests/setup-persistence-journey.test.ts",
  "legacy/tests/init-journey.test.ts",
  "legacy/tests/guided-workflow-hub.test.ts",
  "legacy/tests/native-init-settings.test.ts",
  "legacy/tests/settings-page.test.ts",
  "legacy/tests/settings-repair.test.ts",
  "legacy/tests/settings-rpc.test.ts",
  "legacy/tests/settings-instructions.test.ts",
  "legacy/tests/settings-resume.test.ts",
  "legacy/tests/settings-contract.test.ts",
  "legacy/tests/settings-instructions-join.test.ts",
  "legacy/tests/settings-readiness-regressions.test.ts",
  "legacy/tests/settings-public-journey.test.ts",
  "legacy/tests/settings-admission.test.ts",
  "legacy/tests/settings-doc.test.ts",
  "legacy/tests/settings-page-repair.test.ts",
  "legacy/tests/hivemind-delegate.test.ts",
  "legacy/tests/delegate-refusals.test.ts",
  "legacy/tests/delegate-limits.test.ts",
  "legacy/tests/delegate-selector.test.ts",
  "legacy/tests/nd21-facade.test.ts",
  "legacy/tests/devin-session-remount.test.ts",
  "legacy/tests/child-inventory.test.ts",
  "legacy/tests/child-inventory-plugin.test.ts",
  "legacy/tests/model-slots.test.ts",
  "legacy/tests/native-consent.test.ts",
  "legacy/tests/admission-ledger.test.ts",
  "legacy/tests/legacy-devin-policy.test.ts",
  "legacy/tests/permission-envelope.test.ts",
  "legacy/tests/legacy-permission-boundary.test.ts",
]

const activeTests = movedTests.map((path) => path.replace("legacy/tests/", "test/"))

const runtimeFiles = (directory: string): string[] => {
  if (!existsSync(directory)) return []
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) return runtimeFiles(path)
    return /\.(ts|tsx|mjs)$/.test(entry) ? [relative(ROOT, path)] : []
  })
}

const activeRuntimeFiles = [
  "index.ts",
  "tui.tsx",
  ...runtimeFiles(join(ROOT, "src")),
  ...runtimeFiles(join(ROOT, "bin")),
]

const resolvesToFile = (specifier: string, from: string): boolean => {
  try {
    return statSync(Bun.resolveSync(specifier, from)).isFile()
  } catch {
    return false
  }
}

interface BuildVerdict {
  readonly ok: boolean
  readonly messages: readonly string[]
}

const buildEntrypoint = async (entrypoint: string): Promise<BuildVerdict> => {
  const result = await Bun.build({ entrypoints: [entrypoint], target: "bun", packages: "external", throw: false })
  return { ok: result.success, messages: result.logs.map((log) => log.message) }
}

describe("Phase 1B active surface quarantine", () => {
  test("the exact 25 source and 35 test files exist under legacy and are absent from active discovery", () => {
    expect(movedSources).toHaveLength(25)
    expect(movedTests).toHaveLength(35)
    expect([...activeSources, ...activeTests].filter((path) => existsSync(join(ROOT, path)))).toEqual([])
    if (HAS_LEGACY) {
      expect([...movedSources, ...movedTests].filter((path) => !existsSync(join(ROOT, path)))).toEqual([])
    }
  })

  test("the active package has no direct effect runtime dependency and no active source imports it", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(pkg.dependencies?.effect).toBeUndefined()
    expect(pkg.devDependencies?.effect).toBe("4.1.0")
    expect(activeRuntimeFiles.filter((path) =>
      /from ["']effect["']|import\(["']effect["']\)|require\(["']effect["']\)/.test(readFileSync(join(ROOT, path), "utf8")),
    )).toEqual([])
  })

  test.skipIf(!HAS_LEGACY)("every relative module specifier in the 56 legacy test files resolves to an existing file", () => {
    const legacyTests = join(ROOT, "legacy", "tests")
    const files = readdirSync(legacyTests).filter((entry) => entry.endsWith(".test.ts")).sort()
    const specifiers = new Set<string>()
    const unresolved: { file: string; specifier: string }[] = []
    for (const entry of files) {
      const path = join(legacyTests, entry)
      for (const match of readFileSync(path, "utf8").matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']*)["']/g)) {
        const specifier = match[1]
        if (specifier === undefined || specifiers.has(`${entry}\0${specifier}`)) continue
        specifiers.add(`${entry}\0${specifier}`)
        if (!resolvesToFile(specifier, dirname(path))) unresolved.push({ file: `legacy/tests/${entry}`, specifier })
      }
    }
    expect(files).toHaveLength(56)
    expect(specifiers.size).toBeGreaterThanOrEqual(300)
    expect(unresolved).toEqual([])
  })

  test.skipIf(!HAS_LEGACY)("all 56 legacy test entrypoints build with the package-external Bun pipeline", async () => {
    const legacyTests = join(ROOT, "legacy", "tests")
    const files = readdirSync(legacyTests).filter((entry) => entry.endsWith(".test.ts")).sort()
    const failures: Array<{ file: string; messages: readonly string[] }> = []
    for (const entry of files) {
      const verdict = await buildEntrypoint(join(legacyTests, entry))
      if (!verdict.ok) failures.push({ file: `legacy/tests/${entry}`, messages: verdict.messages })
    }
    expect(files).toHaveLength(56)
    expect(failures).toEqual([])
  }, 120_000)

  test("the build detector fails a missing named export and passes the good control", async () => {
    const directory = mkdtempSync(join(tmpdir(), "legacy-build-detector-"))
    try {
      writeFileSync(join(directory, "dep.ts"), 'export const present = "ok"\n')
      writeFileSync(join(directory, "good.ts"), 'import { present } from "./dep"\nconsole.log(present)\n')
      writeFileSync(join(directory, "bad.ts"), 'import { absent } from "./dep"\nconsole.log(absent)\n')
      const good = await buildEntrypoint(join(directory, "good.ts"))
      const bad = await buildEntrypoint(join(directory, "bad.ts"))
      expect(good.ok).toBe(true)
      expect(bad.ok).toBe(false)
      expect(bad.messages.join("\n")).toContain("absent")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("the active TUI and GUI surfaces use canonical provider RPC without reviving retired legacy surfaces, and the active server names no retired tool or RPC surface", () => {
    const tui = readFileSync(join(ROOT, "tui.tsx"), "utf8")
    expect(tui).not.toContain("settings-page")
    expect(tui).not.toContain("registerSettingsPage")
    expect(tui).not.toContain("hivemind-settings")
    expect(tui).not.toContain("settings-contract")
    expect(tui).toContain("steward.acp.harnesses")
    expect(tui).toContain("ProvidersDialog")

    const guiEntry = readFileSync(join(ROOT, "src/gui.tsx"), "utf8")
    expect(guiEntry).toContain("SettingsPage")
    expect(guiEntry).toContain("steward-acp-harnesses")
    for (const uiPath of [
      "src/gui.tsx",
      "src/gui/harness-icons.tsx",
      "src/gui/styles.ts",
      "src/gui/providers-page.tsx",
      "src/gui/providers-runtime.tsx",
      "src/gui/providers-env.tsx",
      "src/tui/providers-dialog.tsx",
      "src/tui/providers-detail.tsx",
      "src/tui/providers-state.tsx",
    ]) {
      const src = readFileSync(join(ROOT, uiPath), "utf8")
      expect(src).not.toMatch(/from ["'](?:node:|zod|effect|[^"']*\/delegation\/|[^"']*\/opencode\/|[^"']*\/harnesses\/)/)
    }

    const server = readFileSync(join(ROOT, "src/delegation/server.ts"), "utf8")
    for (const name of [
      "hivemind-delegate",
      "delegate-devin",
      "devin-delegate",
      "devin-children",
      "devin_session",
      "hivemind-doctor",
      "hivemind-settings",
      "devin_delegate",
    ]) {
      expect(server).not.toContain(name)
    }
  })
})
