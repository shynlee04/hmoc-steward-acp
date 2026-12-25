// REL-01: the public installer runs as its real CLI inside fully isolated
// fixtures — fake PATH executables, a throwaway HOME/XDG tree, and a
// project config dir. No real host config, no real CLI probes, no network.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "jsonc-parser"
import {
  ANTIGRAVITY_REGISTRY,
  antigravityManagedRoot,
  antigravityPlatform,
  antigravityProfile,
  resolveAntigravityBinaryName,
} from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  REGISTERED_PROFILES,
  RUNTIME_PROFILES,
} from "../src/harness-profile"
import { HARNESS_BUNDLES } from "../src/harnesses/registry"
import {
  HARNESS_MANAGED_ARTIFACTS,
} from "../src/harness-descriptors.mjs"
import { packageSpecFromArgv, resolveLaunch } from "../src/launch-resolution"
import {
  DECLARED_ACP_VERSIONS,
  DECLARED_ACP_VERSIONS_BY_TARGET,
  HARNESS_ACP_RESOLUTION,
  REGISTERED_HARNESS_IDS,
  RUNTIME_HARNESS_IDS,
  declaredAcpVersionFor,
} from "../src/host-detect-fold.mjs"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"

const INSTALLER = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))
const readPackageVersion = (): string => {
  const raw: unknown = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"))
  const version = typeof raw === "object" && raw !== null ? Reflect.get(raw, "version") : undefined
  if (typeof version !== "string" || version.trim() === "") {
    throw new Error("package.json version must be a non-empty string")
  }
  return version
}
const PKG_VERSION = readPackageVersion()
const AGY_CMD = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par"
const HAS_MANAGED_AGY_MANIFEST = antigravityProfile.launch.managedManifest?.(process.platform, process.arch) !== undefined
// The canonical plugin registration id (src/delegation/server.ts
// PLUGIN_ID): minus-prefixed plugin entries are ID/wildcard remove
// directives on this host, never install-family specs.
const PLUGIN_ID = "hmoc-steward-acp"

const fixture = (label: string) => {
  const root = mkdtempSync(join(tmpdir(), `rel01-${label}-`))
  const dirs = {
    bin: join(root, "bin"),
    home: join(root, "home"),
    xdgConfig: join(root, "xdg-config"),
    xdgData: join(root, "xdg-data"),
    project: join(root, "project"),
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
  return { root, ...dirs, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
type Fixture = ReturnType<typeof fixture>

const exe = (dir: string, name: string, body = "#!/bin/sh\nexit 0\n") => {
  const p = join(dir, name)
  writeFileSync(p, body, { mode: 0o755 })
  return p
}
const opencodeVersionStub = (binDir: string, version: string) =>
  exe(binDir, "opencode", `#!/bin/sh\necho ${version}\n`)
const opencodeStub = (binDir: string) => opencodeVersionStub(binDir, "2.1.4")

interface Env {
  [key: string]: string | undefined
  PATH: string
  HOME: string
  XDG_CONFIG_HOME: string
  XDG_DATA_HOME: string
  DEVIN_BIN?: string
  AGY_ACP_BIN?: string
}
const envFor = (f: Fixture, extra: Partial<Env> = {}): Env => ({
  PATH: f.bin,
  HOME: f.home,
  XDG_CONFIG_HOME: f.xdgConfig,
  XDG_DATA_HOME: f.xdgData,
  ...extra,
})
const run = (args: string[], env: Env, cwd?: string) => {
  const r = spawnSync(process.execPath, [INSTALLER, ...args], {
    env,
    encoding: "utf8",
    ...(cwd === undefined ? {} : { cwd }),
  })
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" }
}
const parseConfig = (configPath: string): { plugins?: unknown[] } =>
  parse(readFileSync(configPath, "utf8"), [], { allowTrailingComma: true }) as { plugins?: unknown[] }
const pluginsOf = (configPath: string): unknown[] => parseConfig(configPath).plugins ?? []

// Load-state projection copied from pinned OpenCode v2.0.21
// packages/core/src/plugin/supervisor.ts resolve(): `enabled` starts from
// builtin definitions (ours is never one). `-<selector>` removes matching
// plugin ids. An add whose target matches an already-loaded plugin id is an
// id-select — it enables without loading again; `*`, `.*` and `opencode.*`
// targets select by pattern too. Otherwise the spec loads a package that
// registers its exported id; `packages` is keyed by the spec string, so two
// DISTINCT specs exporting the same id is the host's "Duplicate plugin ID"
// fault — the later entry fails while the earlier pin keeps boot order.
const matchesSelector = (selector: string, id: string) =>
  selector === "*" || (selector.endsWith(".*") ? id.startsWith(selector.slice(0, -1)) : selector === id)
const isIdPatternAdd = (target: string) =>
  target === "*" || target.endsWith(".*") || target.startsWith("opencode.")
const OUR_SPECS = new Set([
  "hivemind-steward-oc-devin",
  "hmoc-steward-acp",
  "github:shynlee04/hivemind-steward-oc-devin",
  "github:shynlee04/hivemind-steward-oc-devin-dev",
  "github:shynlee04/hmoc-steward-acp",
])
const specBase = (t: string) => {
  const s = t.startsWith("npm:") ? t.slice(4) : t
  const i = s.indexOf("@")
  return i <= 0 ? s : s.slice(0, i)
}
const addTarget = (entry: unknown): string | undefined => {
  if (typeof entry === "string" && entry.length && !entry.startsWith("-")) return entry
  if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
    const p = (entry as { package?: unknown }).package
    if (typeof p === "string") return p
  }
  return undefined
}
const hostLoad = (entries: unknown[]): { enabled: boolean; duplicateId: boolean } => {
  const packages = new Map<string, string>()
  const enabled = new Set<string>()
  const loadedIds = () => [...packages.values()]
  for (const entry of entries) {
    if (typeof entry === "string" && entry.startsWith("-") && entry.length > 1) {
      for (const id of [...enabled]) if (matchesSelector(entry.slice(1), id)) enabled.delete(id)
      continue
    }
    const target = addTarget(entry)
    if (target === undefined) continue
    const matched = loadedIds().filter((id) => matchesSelector(target, id))
    if (matched.length > 0 || isIdPatternAdd(target)) {
      for (const id of matched) enabled.add(id)
      continue
    }
    const id = OUR_SPECS.has(specBase(target)) ? PLUGIN_ID : `foreign:${target}`
    const previous = packages.get(target)
    if (previous !== undefined) enabled.delete(previous)
    packages.set(target, id)
    enabled.add(id)
  }
  const orderedIds = loadedIds().filter((id) => enabled.has(id))
  return {
    enabled: enabled.has(PLUGIN_ID),
    duplicateId: orderedIds.filter((id) => id === PLUGIN_ID).length > 1,
  }
}
const projectEnabled = (entries: unknown[]): boolean => hostLoad(entries).enabled

describe("REL-01 installer", () => {
  test("hmoc-steward-acp-package-identity: public name, version, bin and URLs; internal ids frozen", () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
      name: string
      version: string
      description: string
      bin: Record<string, string>
      repository: { url: string }
      homepage: string
      bugs: { url: string }
    }
    expect(pkg.name).toBe("hmoc-steward-acp")
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(pkg.bin).toEqual({ "hmoc-steward-acp": "bin/hmoc-steward-acp.mjs" })
    expect(pkg.repository.url).toBe("git+https://github.com/shynlee04/hmoc-steward-acp.git")
    expect(pkg.homepage).toBe("https://github.com/shynlee04/hmoc-steward-acp#readme")
    expect(pkg.bugs.url).toBe("https://github.com/shynlee04/hmoc-steward-acp/issues")
    // Branding scope covers both native Harnesses.
    expect(pkg.description).toContain("Devin")
    expect(pkg.description).toContain("Antigravity")

    // Internal runtime identifiers stay frozen (REQ-REL-01): the plugin
    // registration id, provider ids, the sentinel model, and the managed
    // Antigravity storage namespace.
    const delegation = readFileSync(fileURLToPath(new URL("../src/delegation/server.ts", import.meta.url)), "utf8")
    expect(delegation).toContain("export { PLUGIN_ID }")
    const identity = readFileSync(fileURLToPath(new URL("../src/process-ownership.ts", import.meta.url)), "utf8")
    expect(identity).toContain('PLUGIN_ID = "hmoc-steward-acp"')
    // REQ-HARN-33: the Provider namespace is the Harness id; the historical
    // `devin-native` / `antigravity-native` IDs stay declared as read-compatibility aliases.
    expect(devinProfile.provider).toBe("devin")
    expect(devinProfile.historicalProviders).toEqual(["devin-native"])
    expect(devinProfile.sentinelModel).toBe("nd-delegate")
    expect(antigravityProfile.provider).toBe("antigravity")
    expect(antigravityProfile.historicalProviders).toEqual(["antigravity-native"])
    expect(antigravityManagedRoot({ XDG_DATA_HOME: "/tmp/xdg-data" })).toContain(PLUGIN_ID)
    expect(antigravityManagedRoot({ XDG_DATA_HOME: "/tmp/xdg-data" })).toContain("antigravity-acp")
  }, INSTALLER_TIMEOUT_MS)

  test("installer-scope-flag: --scope project writes the cwd config and refuses conflicting or unknown scopes untouched", () => {
    const f = fixture("scope")
    try {
      opencodeStub(f.bin)
      const agy = exe(f.root, AGY_CMD)
      const config = join(f.project, "opencode.json")

      const r = run(["--scope", "project"], envFor(f, { AGY_ACP_BIN: agy }), f.project)
      expect(r.code).toBe(0)
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])

      const conflict = run(["--scope", "global", "--project", f.project], envFor(f, { AGY_ACP_BIN: agy }))
      expect(conflict.code).toBe(3)
      expect(conflict.err).toContain("mutually exclusive")
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])

      const unknown = run(["--scope", "workspace"], envFor(f, { AGY_ACP_BIN: agy }))
      expect(unknown.code).toBe(3)
      expect(unknown.err).toContain('"global" or "project"')
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-version-flag: --version prints package.json version and exits 0 before any prerequisite check", () => {
    const f = fixture("version")
    try {
      // PATH holds nothing at all — no opencode, no devin — so any prerequisite
      // work before the flag would fail the run.
      const r = run(["--version"], envFor(f))
      expect(r.code).toBe(0)
      expect(r.out.trim()).toBe(PKG_VERSION)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-host-version-floor: refuses below 2.1.4 and v3, accepts 2.1.4 and later supported v2", () => {
    const f = fixture("host-floor")
    try {
      exe(f.bin, "devin")
      const config = join(f.project, "opencode.json")

      for (const version of ["2.0.32", "2.1.3", "3.0.0", "2.1.4-beta.1", "not-a-version", ""]) {
        opencodeVersionStub(f.bin, version)
        rmSync(config, { force: true })
        const r = run(["--project", f.project], envFor(f))
        expect(r.code).toBe(1)
        expect(r.err).toContain("expected v2.1.4")
        expect(existsSync(config)).toBe(false)
      }

      for (const version of ["2.1.4", "2.2.0", "v2.1.4", "2.6.7", "opencode v2.6.7"]) {
        opencodeVersionStub(f.bin, version)
        rmSync(config, { force: true })
        const r = run(["--project", f.project], envFor(f))
        expect(r.code).toBe(0)
        expect(r.err).not.toContain("verdict=newer")
        expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])
      }

      for (const newerVersion of ["2.7.0", "2.6.8-rc.1"]) {
        opencodeVersionStub(f.bin, newerVersion)
        rmSync(config, { force: true })
        const r = run(["--project", f.project], envFor(f))
        expect(r.code).toBe(0)
        expect(r.err).toContain("verdict=newer")
        expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-host-version-vendor-banner: the real `opencode vX.Y.Z` output parses; the prefix never loosens floor or shape", () => {
    const f = fixture("host-banner")
    try {
      exe(f.bin, "devin")
      const config = join(f.project, "opencode.json")
      // The actual installed host prints `opencode v2.1.4` (v2.1.4
      // darwin-arm64 witness), not a bare semver (FB041-BIN-1).
      opencodeVersionStub(f.bin, "opencode v2.1.4")

      const check = run(["--check"], envFor(f))
      expect(check.code).toBe(0)
      expect(check.out).toContain("ok: opencode v2.1.4")
      for (const id of ["devin", "antigravity", "claude-acp", "cursor", "github-copilot"]) {
        expect(check.out).toContain(`harness ${id} acpBinary:`)
      }
      expect(check.out).not.toContain("harness freebuff acpBinary")

      writeFileSync(config, '{ "plugins": ["file:///existing/other-plugin"], "model": "m", "customKey": 1 }\n')
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)
      expect(pluginsOf(config)).toEqual(["file:///existing/other-plugin", "hmoc-steward-acp"])
      const written = readFileSync(config, "utf8")
      expect(written).toContain('"model"')
      expect(written).toContain('"customKey"')

      for (const version of [
        "opencode v2.1.3",
        "opencode 3.0.0",
        "opencode v2.01.004",
        "opencode",
        "opencode v2.1",
        "installer reports opencode v2.1.4",
        "openkode v2.1.4",
      ]) {
        opencodeVersionStub(f.bin, version)
        rmSync(config, { force: true })
        const r = run(["--project", f.project], envFor(f))
        expect(r.code).toBe(1)
        expect(r.err).toContain("expected v2.1.4")
        expect(existsSync(config)).toBe(false)
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-host-version-probe: a valid banner from a failed probe cannot authorize a config write", () => {
    const f = fixture("host-failed-probe")
    try {
      exe(f.bin, "devin")
      exe(f.bin, "opencode", "#!/bin/sh\necho opencode v2.1.4\nexit 17\n")
      const config = join(f.project, "opencode.json")
      const original = '{ "plugins": ["file:///existing/other-plugin"] }\n'
      writeFileSync(config, original)

      const result = run(["--project", f.project], envFor(f))

      expect(result.code).toBe(1)
      expect(result.err).toContain("opencode --version failed (nonzero-exit)")
      expect(result.err).toContain("expected v2.1.4")
      expect(readFileSync(config, "utf8")).toBe(original)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-antigravity-only-success: configures with AGY_ACP_BIN, agy on PATH/~/.local/bin, or managed fallback and no devin anywhere", () => {
    const f = fixture("agy-only")
    try {
      opencodeStub(f.bin)
      const agy = exe(f.root, AGY_CMD)
      const config = join(f.project, "opencode.json")

      const r = run(["--project", f.project], envFor(f, { AGY_ACP_BIN: agy }))
      expect(r.code).toBe(0)
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])
      expect(r.out + r.err).not.toContain("Pass --force")

      // Managed install under XDG_DATA_HOME satisfies Antigravity alone on targets with a measured
      // per-member manifest (macOS/Windows); archive-only targets (Linux 1.5.2) fail closed until
      // `agy` or `AGY_ACP_BIN` is present, matching runtime `verifyManagedSelection`.
      const agyVersion = ANTIGRAVITY_REGISTRY.version
      expect(agyVersion).toBe("1.4.3")
      const managed = join(f.xdgData, "opencode", "hmoc-steward-acp", "antigravity-acp", agyVersion)
      mkdirSync(managed, { recursive: true })
      const managedExe = exe(managed, AGY_CMD)
      chmodSync(managedExe, 0o755)
      const f2 = { ...f, project: join(f.root, "project2") }
      mkdirSync(f2.project)
      const r2 = run(["--project", f2.project], envFor(f))
      const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const antigravityRow = (resolved: string, suffix: string): RegExp =>
        new RegExp(`^[^\\n]*harness antigravity acpBinary: resolved=${escapeRegExp(resolved)}[^\\n]*${escapeRegExp(suffix)}[^\\n]*$`, "m")

      if (HAS_MANAGED_AGY_MANIFEST) {
        expect(r2.code).toBe(0)
        expect(pluginsOf(join(f2.project, "opencode.json"))).toEqual(["hmoc-steward-acp"])
        const checkManaged = run(["--check", "--project", f2.project], envFor(f))
        expect(checkManaged.code).toBe(0)
        expect(checkManaged.out).toMatch(antigravityRow(managedExe, "declared=1.4.3 tested=1.4.3 verdict=consistent"))
      } else {
        expect(r2.code).toBe(2)
        expect(existsSync(join(f2.project, "opencode.json"))).toBe(false)
      }

      // `~/.local/bin/agy` satisfies Antigravity on every platform, takes precedence over managed
      // `agy_acp_server`, and never borrows the managed 1.4.3 pin.
      const localBin = join(f.home, ".local", "bin")
      mkdirSync(localBin, { recursive: true })
      const homeAgy = exe(localBin, "agy")
      if (!HAS_MANAGED_AGY_MANIFEST) {
        const rHomeInstall = run(["--project", f2.project], envFor(f))
        expect(rHomeInstall.code).toBe(0)
        expect(pluginsOf(join(f2.project, "opencode.json"))).toEqual(["hmoc-steward-acp"])
      }
      const checkHomeAgy = run(["--check", "--project", f2.project], envFor(f))
      expect(checkHomeAgy.code).toBe(0)
      expect(checkHomeAgy.out).toMatch(antigravityRow(homeAgy, "declared=null tested=null verdict=unverified"))

      // `agy` on PATH wins over both `~/.local/bin/agy` and managed `agy_acp_server`.
      const pathAgy = exe(f.bin, "agy")
      const checkPathAgy = run(["--check", "--project", f2.project], envFor(f))
      expect(checkPathAgy.code).toBe(0)
      expect(checkPathAgy.out).toMatch(antigravityRow(pathAgy, "declared=null tested=null verdict=unverified"))
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-managed-path-parity: the installer's managed Antigravity path matches the bundle and generated descriptors", () => {
    const f = fixture("managed-parity")
    try {
      opencodeStub(f.bin)
      const version = ANTIGRAVITY_REGISTRY.version
      expect(version).toBe("1.4.3")
      const agyBundle = HARNESS_BUNDLES.find((bundle) => bundle.adapter.id === "antigravity")
      expect(agyBundle).toBeDefined()
      const managedDescriptor = HARNESS_MANAGED_ARTIFACTS["antigravity"]
      expect(managedDescriptor).toBeDefined()
      expect(managedDescriptor?.managedArtifactDir).toBe(agyBundle?.detect.managedArtifactDir)
      expect(managedDescriptor?.managedBinaryNames).toEqual(agyBundle?.detect.managedBinaryNames)
      expect(DECLARED_ACP_VERSIONS["antigravity"]).toBe(version)
      const targetVersion = antigravityPlatform()?.version ?? version
      expect(antigravityManagedRoot(envFor(f))).toBe(
        join(f.xdgData, "opencode", PLUGIN_ID, managedDescriptor?.managedArtifactDir ?? "", targetVersion),
      )
      const installerSrc = readFileSync(INSTALLER, "utf8")
      expect(installerSrc).toContain("HARNESS_MANAGED_ARTIFACTS")
      expect(installerSrc).toContain("DECLARED_ACP_VERSIONS")
      expect(installerSrc).not.toContain("AGY_BINARY_NAME")

      const managed = join(f.xdgData, "opencode", PLUGIN_ID, managedDescriptor?.managedArtifactDir ?? "", targetVersion)
      mkdirSync(managed, { recursive: true })
      exe(managed, AGY_CMD)
      const r = run(["--project", f.project], envFor(f))
      if (HAS_MANAGED_AGY_MANIFEST) {
        expect(r.code).toBe(0)
        expect(pluginsOf(join(f.project, "opencode.json"))).toEqual(["hmoc-steward-acp"])
      } else {
        expect(r.code).toBe(2)
        expect(antigravityProfile.launch.managedInstallFor?.(envFor(f), undefined)).toBeUndefined()
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-managed-legacy-fallback: reads the legacy data root only when the canonical managed path is missing and never migrates", () => {
    const f = fixture("managed-legacy")
    try {
      opencodeStub(f.bin)
      const agyVersion = "1.4.3"
      const legacyManaged = join(f.xdgData, "opencode", "hivemind-steward-oc-devin", "antigravity-acp", agyVersion)
      mkdirSync(legacyManaged, { recursive: true })
      const legacyExe = exe(legacyManaged, AGY_CMD)
      chmodSync(legacyExe, 0o755)
      const canonicalManaged = join(f.xdgData, "opencode", "hmoc-steward-acp", "antigravity-acp", agyVersion)

      if (HAS_MANAGED_AGY_MANIFEST) {
        const checkLegacy = run(["--check", "--project", f.project], envFor(f))
        expect(checkLegacy.code, checkLegacy.err).toBe(0)
        expect(checkLegacy.out).toContain(`harness antigravity acpBinary: resolved=${legacyExe}`)
        expect(checkLegacy.out).toContain("declared=1.4.3 tested=1.4.3 verdict=consistent")
        // Read-only fallback: the installer CLI never copies or migrates managed data.
        expect(existsSync(canonicalManaged)).toBe(false)
        expect(readFileSync(legacyExe, "utf8")).toBe("#!/bin/sh\nexit 0\n")

        // An existing canonical managed path always wins over the legacy fallback.
        mkdirSync(canonicalManaged, { recursive: true })
        const canonicalExe = exe(canonicalManaged, AGY_CMD)
        chmodSync(canonicalExe, 0o755)
        const checkCanonical = run(["--check", "--project", f.project], envFor(f))
        expect(checkCanonical.code, checkCanonical.err).toBe(0)
        expect(checkCanonical.out).toContain(`harness antigravity acpBinary: resolved=${canonicalExe}`)
        expect(checkCanonical.out).not.toContain(`resolved=${legacyExe}`)

        // Wiring the project succeeds through the read-only legacy fallback without migrating.
        rmSync(canonicalManaged, { recursive: true, force: true })
        const install = run(["--project", f.project], envFor(f))
        expect(install.code, install.err).toBe(0)
        expect(pluginsOf(join(f.project, "opencode.json"))).toEqual(["hmoc-steward-acp"])
        expect(existsSync(canonicalManaged)).toBe(false)
      } else {
        const checkLegacy = run(["--check", "--project", f.project], envFor(f))
        expect(checkLegacy.code).toBe(2)
        expect(existsSync(canonicalManaged)).toBe(false)
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-vendor-fact-parity: generated descriptors, vertical bundles, and installer stay identical with planted drift rejection", () => {
    const installerSrc = readFileSync(INSTALLER, "utf8")
    expect(installerSrc).toContain("harness-descriptors.mjs")
    expect(installerSrc).toContain("declaredAcpVersionFor")
    expect(installerSrc).not.toContain('"1.5.2"')
    expect(installerSrc).not.toContain("AGY_BINARY_NAME")

    const compareDescriptorsToBundles = (
      bundles: typeof HARNESS_BUNDLES,
      resolutionTable: typeof HARNESS_ACP_RESOLUTION,
      declaredTable: typeof DECLARED_ACP_VERSIONS,
      managedTable: typeof HARNESS_MANAGED_ARTIFACTS,
    ): string[] => {
      const drifts: string[] = []
      for (const bundle of bundles) {
        const id = bundle.adapter.id
        const actualRes = resolutionTable[id]
        if (JSON.stringify(actualRes) !== JSON.stringify(bundle.detect.resolution)) {
          drifts.push(`${id}: resolution mismatch`)
        }
        const actualDeclared = declaredTable[id] ?? null
        if (actualDeclared !== bundle.detect.declared) {
          drifts.push(`${id}: declared version mismatch (${String(actualDeclared)} !== ${String(bundle.detect.declared)})`)
        }
        const actualManaged = managedTable[id]
        if (bundle.detect.managedBinaryNames !== undefined) {
          if (JSON.stringify(actualManaged?.managedBinaryNames) !== JSON.stringify(bundle.detect.managedBinaryNames)) {
            drifts.push(`${id}: managedBinaryNames mismatch`)
          }
          if (actualManaged?.managedArtifactDir !== bundle.detect.managedArtifactDir) {
            drifts.push(`${id}: managedArtifactDir mismatch`)
          }
        }
      }
      return drifts
    }

    expect(
      compareDescriptorsToBundles(HARNESS_BUNDLES, HARNESS_ACP_RESOLUTION, DECLARED_ACP_VERSIONS, HARNESS_MANAGED_ARTIFACTS),
    ).toEqual([])

    const agyManaged = HARNESS_MANAGED_ARTIFACTS["antigravity"]
    for (const platform of ["darwin", "win32"] as const) {
      expect(agyManaged?.managedBinaryNames?.[platform]).toBe(resolveAntigravityBinaryName(platform))
    }
    expect(agyManaged?.managedBinaryNames?.["linux"]).toBeUndefined()

    for (const bundle of HARNESS_BUNDLES) {
      const profile = bundle.profile
      const spec = HARNESS_ACP_RESOLUTION[profile.id]
      expect(spec, profile.id).toBeDefined()
      const declared = profile.launch.homeFallback ?? []
      expect(declared.length, profile.id).toBeGreaterThan(0)
      expect((spec?.homeFallback ?? []).map((s) => `${s.base} ${s.relPath}`), profile.id).toEqual(
        declared.map((s) => `${s.base} ${s.relPath}`),
      )
      expect(
        (spec?.homeFallback ?? []).filter((s) => s.extensions !== undefined).map((s) => (s.extensions ?? []).join(",")),
        profile.id,
      ).toEqual(declared.filter((s) => s.extensions !== undefined).map((s) => (s.extensions ?? []).join(",")))
      expect(spec?.fallbackCommands ?? [], `${profile.id} fallbackCommands`).toEqual([...(profile.launch.fallbackCommands ?? [])])
      expect(spec?.commands ?? [], `${profile.id} commands`).toEqual([...(profile.launch.commands ?? [])])
      expect(spec?.variantCommand, `${profile.id} variantCommand`).toBe(profile.launch.variantCommand?.("language-server"))

      if (profile.id === "antigravity") {
        expect(profile.launch.acpVersionForTarget?.("darwin", "arm64")).toBe("1.4.3")
        expect(profile.launch.acpVersionForTarget?.("win32", "x64")).toBe("1.4.3")
        expect(profile.launch.acpVersionForTarget?.("linux", "x64")).toBe("1.5.2")
        expect(DECLARED_ACP_VERSIONS_BY_TARGET["antigravity"]).toEqual(bundle.detect.byTarget)
      } else {
        expect(profile.launch.acpVersionForTarget).toBeUndefined()
      }
    }

    // Planted drift control: drifting a single bundle version or managed binary name must fail parity.
    const driftedDeclared = { ...DECLARED_ACP_VERSIONS, "claude-acp": "9.9.9-drifted" }
    expect(
      compareDescriptorsToBundles(HARNESS_BUNDLES, HARNESS_ACP_RESOLUTION, driftedDeclared, HARNESS_MANAGED_ARTIFACTS),
    ).toContain("claude-acp: declared version mismatch (9.9.9-drifted !== 0.118.1)")
    const driftedManaged = {
      ...HARNESS_MANAGED_ARTIFACTS,
      antigravity: {
        ...HARNESS_MANAGED_ARTIFACTS["antigravity"],
        managedBinaryNames: { darwin: "wrong_binary.par", win32: "agy_acp_server.exe" },
      },
    }
    expect(
      compareDescriptorsToBundles(HARNESS_BUNDLES, HARNESS_ACP_RESOLUTION, DECLARED_ACP_VERSIONS, driftedManaged),
    ).toContain("antigravity: managedBinaryNames mismatch")
  }, INSTALLER_TIMEOUT_MS)

  test("installer-detection-registry-parity: the fold's registered harness tables match the profile declarations", () => {
    // The fold's plain-JS registry tables are the installer's detection
    // contract — pinned equal to the TypeScript profile registry field by
    // field so a profile edit never drifts silently from what --check
    // resolves and reports.
    expect(REGISTERED_HARNESS_IDS).toEqual(REGISTERED_PROFILES.map((profile) => profile.id))
    expect(RUNTIME_HARNESS_IDS).toEqual(RUNTIME_PROFILES.map((profile) => profile.id))
    for (const profile of REGISTERED_PROFILES) {
      const spec = HARNESS_ACP_RESOLUTION[profile.id]
      expect(spec, profile.id).toBeDefined()
      if (spec !== undefined) {
        expect(spec.precedence, `${profile.id} precedence`).toBe(profile.launch.precedence ?? "env-first")
      }
      expect(spec?.envOverride).toBe(profile.launch.envOverride)
      expect(spec?.envOverrideAliases ?? []).toEqual(profile.launch.envOverrideAliases ?? [])
      expect(spec?.optionBin).toBe(profile.options.bin ?? null)
      expect(spec?.defaultCommand).toBe(profile.launch.defaultCommand ?? null)
      const expectedSubcmd =
        profile.launch.defaultCommand === undefined
          ? []
          : profile.launch.argv(profile.launch.defaultCommand, undefined, "linux").slice(1)
      expect(spec?.acpSubcommand ?? [], `${profile.id} acpSubcommand`).toEqual(expectedSubcmd)
      const stripPkgVersion = (pkgSpec: string | undefined): string | undefined => {
        if (pkgSpec === undefined) return undefined
        const at = pkgSpec.lastIndexOf("@")
        return at > 0 ? pkgSpec.slice(0, at) : pkgSpec
      }
      const expectedInstallPkg =
        profile.launch.acpPackage ??
        stripPkgVersion(profile.launch.variantArgv !== undefined ? packageSpecFromArgv(profile.launch.variantArgv("npx", "cli")) : undefined)
      expect(spec?.installPackage, `${profile.id} installPackage`).toBe(expectedInstallPkg)
      const expectedVariantPkg = stripPkgVersion(
        profile.launch.variantArgv !== undefined ? packageSpecFromArgv(profile.launch.variantArgv("npx", "language-server")) : undefined,
      )
      expect(spec?.variantInstallPackage, `${profile.id} variantInstallPackage`).toBe(expectedVariantPkg)
      expect(spec?.signInLabel, `${profile.id} signInLabel`).toBe(profile.accountIsolation?.signInLabel)
      expect(spec?.commands ?? []).toEqual(profile.launch.commands ?? [])
      expect(spec?.variantCommand).toBe(profile.launch.variantCommand?.("language-server"))
      expect(spec?.fallbackCommands ?? []).toEqual(profile.launch.fallbackCommands ?? [])
      expect(spec?.configAliases ?? []).toEqual(profile.configAliases ?? [])
      expect((spec?.homeFallback ?? []).map((s) => `${s.base} ${s.relPath}`)).toEqual(
        (profile.launch.homeFallback ?? []).map((s) => `${s.base} ${s.relPath}`),
      )
      expect(spec?.managedInstall).toBe(profile.launch.managedInstallFor !== undefined)
      expect(DECLARED_ACP_VERSIONS[profile.id] ?? null).toBe(profile.launch.acpVersion ?? null)
      if (profile.launch.acpVersionForTarget !== undefined) {
        const byTarget = DECLARED_ACP_VERSIONS_BY_TARGET[profile.id]
        expect(byTarget, `${profile.id} DECLARED_ACP_VERSIONS_BY_TARGET`).toBeDefined()
        for (const [platform, arch] of [
          ["darwin", "arm64"],
          ["darwin", "x64"],
          ["win32", "x64"],
          ["win32", "arm64"],
          ["linux", "x64"],
          ["linux", "arm64"],
        ] as const) {
          const expected = profile.launch.acpVersionForTarget(platform, arch) ?? null
          expect(byTarget?.[`${platform}-${arch}`] ?? null, `${profile.id} ${platform}-${arch}`).toBe(expected)
          expect(declaredAcpVersionFor(profile.id, platform, arch), `${profile.id} declaredAcpVersionFor ${platform}-${arch}`).toBe(expected)
        }
        expect(declaredAcpVersionFor(profile.id, "linux", "x64", "/usr/local/bin/agy")).toBeNull()
        expect(declaredAcpVersionFor(profile.id, "linux", "x64", "/opt/managed/agy_acp_server.par")).toBe("1.5.2")
      }
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-override-executable-validation: explicit env and option overrides fail closed even under --force", () => {
    const f = fixture("override")
    try {
      opencodeStub(f.bin)
      const devinExe = exe(f.bin, "devin")
      const agyExe = exe(f.root, AGY_CMD)
      const dir = join(f.root, "a-directory")
      mkdirSync(dir)
      const nonExe = join(f.root, "not-executable")
      writeFileSync(nonExe, "x", { mode: 0o644 })
      const missing = join(f.root, "absent-binary")
      const projectArg = ["--project", f.project]

      // Invalid explicit env overrides are never bypassed by --force across all 5 profiles + aliases.
      const badEnvCases: [Partial<Env>, string][] = [
        [{ DEVIN_BIN: missing }, "DEVIN_BIN"],
        [{ DEVIN_BIN: dir }, "DEVIN_BIN"],
        [{ DEVIN_BIN: nonExe }, "DEVIN_BIN"],
        [{ AGY_ACP_BIN: dir }, "AGY_ACP_BIN"],
        [{ AGY_ACP_BIN: nonExe }, "AGY_ACP_BIN"],
        [{ CLAUDE_ACP_BIN: missing }, "CLAUDE_ACP_BIN"],
        [{ CLAUDE_CODE_ACP: nonExe }, "CLAUDE_CODE_ACP"],
        [{ CURSOR_AGENT_BIN: dir }, "CURSOR_AGENT_BIN"],
        [{ GROK_AGENT_BIN: missing }, "GROK_AGENT_BIN"],
        [{ COPILOT_ACP_BIN: nonExe }, "COPILOT_ACP_BIN"],
      ]
      for (const [env, bad] of badEnvCases) {
        const r = run([...projectArg, "--force"], envFor(f, env))
        expect(r.code).toBe(2)
        expect(r.err).toContain(bad)
      }

      // Existing plugin-option overrides fail closed too — for every harness's
      // nested bin facet, configAliases, and flat alias, even under --force, and
      // even when a same-harness PATH default is present. A set-but-wrong-typed
      // value is an invalid claim, never silently skipped.
      const optionCases: { options: Record<string, unknown>; needle: string }[] = [
        { options: { harnesses: { devin: { bin: missing } } }, needle: "harnesses.devin.bin" },
        { options: { antigravity_bin: dir }, needle: "antigravity_bin" },
        { options: { harnesses: { antigravity: { bin: nonExe } } }, needle: "harnesses.antigravity.bin" },
        { options: { antigravity_bin: 42 }, needle: "antigravity_bin" },
        { options: { harnesses: { devin: { bin: 0 } } }, needle: "harnesses.devin.bin" },
        { options: { harnesses: { devin: { bin: "" } } }, needle: "harnesses.devin.bin" },
        { options: { claude_bin: missing }, needle: "claude_bin" },
        { options: { harnesses: { "claude-acp": { bin: nonExe } } }, needle: "harnesses.claude-acp.bin" },
        { options: { harnesses: { claude: { bin: dir } } }, needle: "harnesses.claude.bin" },
        { options: { cursor_bin: nonExe }, needle: "cursor_bin" },
        { options: { harnesses: { cursor: { bin: missing } } }, needle: "harnesses.cursor.bin" },
        { options: { harnesses: { grok: { bin: dir } } }, needle: "harnesses.grok.bin" },
        { options: { harnesses: { "grok-build": { bin: 7 } } }, needle: "harnesses.grok-build.bin" },
        { options: { copilot_bin: missing }, needle: "copilot_bin" },
        { options: { harnesses: { "github-copilot": { bin: nonExe } } }, needle: "harnesses.github-copilot.bin" },
      ]
      for (const { options, needle } of optionCases) {
        writeFileSync(
          join(f.project, "opencode.json"),
          JSON.stringify({ plugins: [{ package: "hivemind-steward-oc-devin", options }] }),
        )
        const r = run([...projectArg, "--force"], envFor(f, { DEVIN_BIN: devinExe, AGY_ACP_BIN: agyExe }))
        expect(r.code).toBe(2)
        expect(r.err).toContain(needle)
      }

      // Valid overrides satisfy each of the 5 harnesses independently with no other harness present.
      writeFileSync(join(f.project, "opencode.json"), "{}")
      const bare = run(projectArg, envFor(f, { DEVIN_BIN: "devin" }))
      expect(bare.code).toBe(0)

      for (const profile of REGISTERED_PROFILES) {
        const exePath = exe(f.root, `valid-${profile.id}`)
        writeFileSync(join(f.project, "opencode.json"), "{}")
        const viaEnv = run(projectArg, envFor(f, { [profile.launch.envOverride]: exePath }))
        expect(viaEnv.code, `${profile.id} env override`).toBe(0)

        const optionBinKey = profile.options.bin
        if (optionBinKey !== undefined) {
          writeFileSync(
            join(f.project, "opencode.json"),
            JSON.stringify({ plugins: [{ package: "hivemind-steward-oc-devin", options: { [optionBinKey]: exePath } }] }),
          )
          const viaFlatOption = run(projectArg, { PATH: f.bin, HOME: f.home, XDG_CONFIG_HOME: f.xdgConfig, XDG_DATA_HOME: f.xdgData })
          expect(viaFlatOption.code, `${profile.id} flat option`).toBe(0)
        }

        writeFileSync(
          join(f.project, "opencode.json"),
          JSON.stringify({
            plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { [profile.id]: { bin: exePath } } } }],
          }),
        )
        const viaNestedOption = run(projectArg, { PATH: f.bin, HOME: f.home, XDG_CONFIG_HOME: f.xdgConfig, XDG_DATA_HOME: f.xdgData })
        expect(viaNestedOption.code, `${profile.id} nested option`).toBe(0)
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-binary-precedence-parity: Devin prefers harnesses.devin.bin over DEVIN_BIN while Antigravity, Claude, Cursor, and Copilot prefer env over option, still failing closed on any invalid claim", () => {
    const f = fixture("precedence")
    try {
      opencodeStub(f.bin)
      const missing = join(f.root, "absent-bin")
      const config = join(f.project, "opencode.json")

      const envBins: Record<string, string> = {}
      const optBins: Record<string, string> = {}
      const envOverrides: Record<string, string> = {}
      const harnessOptions: Record<string, { bin: string }> = {}
      for (const profile of REGISTERED_PROFILES) {
        const envBin = exe(f.root, `env-${profile.id}`)
        const optBin = exe(f.root, `opt-${profile.id}`)
        envBins[profile.id] = envBin
        optBins[profile.id] = optBin
        envOverrides[profile.launch.envOverride] = envBin
        harnessOptions[profile.id] = { bin: optBin }
      }

      writeFileSync(
        config,
        JSON.stringify({
          plugins: [{ package: "hmoc-steward-acp", options: { harnesses: harnessOptions } }],
        }),
      )
      const allValid = run(["--check", "--project", f.project], envFor(f, envOverrides))
      expect(allValid.code, allValid.err).toBe(0)
      for (const profile of REGISTERED_PROFILES) {
        const envBin = envBins[profile.id]!
        const optBin = optBins[profile.id]!
        if (profile.launch.precedence === "configured-first") {
          expect(allValid.out, `${profile.id} configured-first`).toContain(`${profile.id} ${optBin}`)
          expect(allValid.out, `${profile.id} configured-first`).not.toContain(`${profile.id} ${envBin}`)
        } else {
          expect(allValid.out, `${profile.id} env-first`).toContain(`${profile.id} ${envBin}`)
          expect(allValid.out, `${profile.id} env-first`).not.toContain(`${profile.id} ${optBin}`)
        }
      }

      // Even when the higher-precedence claim is valid, an invalid lower-precedence claim still fails closed for every profile.
      for (const profile of REGISTERED_PROFILES) {
        if (profile.launch.precedence === "configured-first") {
          writeFileSync(
            config,
            JSON.stringify({
              plugins: [{ package: "hmoc-steward-acp", options: { harnesses: harnessOptions } }],
            }),
          )
          const badEnv = run(
            ["--check", "--project", f.project],
            envFor(f, { ...envOverrides, [profile.launch.envOverride]: missing }),
          )
          expect(badEnv.code, `${profile.id} bad lower env`).toBe(2)
          expect(badEnv.err).toContain(profile.launch.envOverride)
        } else {
          writeFileSync(
            config,
            JSON.stringify({
              plugins: [
                {
                  package: "hmoc-steward-acp",
                  options: { harnesses: { ...harnessOptions, [profile.id]: { bin: missing } } },
                },
              ],
            }),
          )
          const badOpt = run(["--check", "--project", f.project], envFor(f, envOverrides))
          expect(badOpt.code, `${profile.id} bad lower option`).toBe(2)
          expect(badOpt.err).toContain(`harnesses.${profile.id}.bin`)
        }
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-launch-resolution-parity-all-five: commands, variantCommand, homeFallback, fallbackCommands, and acpVersionForTarget resolve consistently across all 5 profiles", () => {
    const f = fixture("launch-all5")
    try {
      opencodeStub(f.bin)

      // 1. Cursor commands (`grok` on PATH), Copilot `variantCommand` (`copilot-language-server` on PATH),
      //    and `homeFallback` across all 5 profiles in `--check`.
      const grokPath = exe(f.bin, "grok")
      const copilotLsPath = exe(f.bin, "copilot-language-server")
      const devinHome = join(f.home, ".local", "bin", "devin")
      const agyHome = join(f.home, ".local", "bin", "agy")
      const claudeHome = join(f.home, ".local", "bin", "claude-agent-acp")
      mkdirSync(join(f.home, ".local", "bin"), { recursive: true })
      writeFileSync(devinHome, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(agyHome, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(claudeHome, "#!/bin/sh\nexit 0\n", { mode: 0o755 })

      writeFileSync(
        join(f.project, "opencode.json"),
        JSON.stringify({
          plugins: [
            {
              package: "hmoc-steward-acp",
              options: { harnesses: { "github-copilot": { runtimeVariant: "language-server" } } },
            },
          ],
        }) + "\n",
      )
      const checkCmds = run(["--check", "--project", f.project], envFor(f))
      expect(checkCmds.code).toBe(0)
      expect(checkCmds.out).toContain(`devin ${devinHome}`)
      expect(checkCmds.out).toContain(`antigravity ${agyHome}`)
      expect(checkCmds.out).toContain(`claude-acp ${claudeHome}`)
      expect(checkCmds.out).toContain(`cursor ${grokPath}`)
      expect(checkCmds.out).toContain(`github-copilot ${copilotLsPath}`)

      // 2. Grok `~/.grok/bin/agent-host` and Copilot `~/.local/bin/copilot` homeFallback when PATH has only opencode.
      rmSync(grokPath, { force: true })
      rmSync(copilotLsPath, { force: true })
      mkdirSync(join(f.home, ".grok", "bin"), { recursive: true })
      const grokHostHome = exe(join(f.home, ".grok", "bin"), "agent-host")
      const copilotHome = exe(join(f.home, ".local", "bin"), "copilot")

      writeFileSync(join(f.project, "opencode.json"), "{}\n")
      const checkHomeFallbacks = run(["--check", "--project", f.project], envFor(f))
      expect(checkHomeFallbacks.code).toBe(0)
      expect(checkHomeFallbacks.out).toContain(`cursor ${grokHostHome}`)
      expect(checkHomeFallbacks.out).toContain(`github-copilot ${copilotHome}`)

      // 3. Runtime `resolveLaunch` resolves `fallbackCommands` (`npx`) when default CLI/homeFallback are absent
      //    for `claude-acp` and `github-copilot`, and `antigravityProfile.launch.acpVersionForTarget` differentiates targets.
      const npxOnlyDir = join(f.root, "npx-only")
      mkdirSync(npxOnlyDir, { recursive: true })
      const npxBin = exe(npxOnlyDir, "npx")
      const emptyHome = join(f.root, "empty-home")
      mkdirSync(emptyHome, { recursive: true })
      for (const pkgProfile of [claudeAcpProfile, githubCopilotProfile] as const) {
        const res = resolveLaunch(pkgProfile.launch, {}, f.project, {
          PATH: npxOnlyDir,
          HOME: emptyHome,
        })
        expect(res.outcome.kind).toBe("resolved")
        if (res.outcome.kind === "resolved") {
          expect(res.outcome.executable).toBe(realpathSync(npxBin))
          expect(res.outcome.resolvedViaFallbackCommand).toBe(true)
          expect(res.outcome.resolvedViaPackageRunner).toBe(true)
          expect(res.outcome.acpBinaryVersion).toBe(pkgProfile.launch.acpVersion)
        }
      }
      expect(devinProfile.launch.acpVersionForTarget).toBeUndefined()
      expect(claudeAcpProfile.launch.acpVersionForTarget).toBeUndefined()
      expect(cursorProfile.launch.acpVersionForTarget).toBeUndefined()
      expect(githubCopilotProfile.launch.acpVersionForTarget).toBeUndefined()
      expect(antigravityProfile.launch.acpVersionForTarget?.("darwin", "arm64")).toBe("1.4.3")
      expect(antigravityProfile.launch.acpVersionForTarget?.("win32", "arm64")).toBe("1.4.3")
      expect(antigravityProfile.launch.acpVersionForTarget?.("linux", "x64")).toBe("1.5.2")
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-local-path-claims: a path entry resolving to this plugin gets fail-closed claim validation and satisfies detection", () => {
    const f = fixture("local-claims")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const agyExe = exe(f.root, AGY_CMD)
      const ourBuild = join(f.root, "ourbuild")
      mkdirSync(ourBuild)
      writeFileSync(join(ourBuild, "package.json"), JSON.stringify({ name: "hmoc-steward-acp", version: PKG_VERSION }))
      const config = join(f.project, "opencode.json")
      const missing = join(f.root, "absent-agy")
      const dir = join(f.root, "a-directory")
      mkdirSync(dir)
      const nonExe = join(f.root, "not-executable")
      writeFileSync(nonExe, "x", { mode: 0o644 })

      // An explicit bin claim on a path entry that IS this plugin (the
      // resolved directory's package.json names hmoc-steward-acp) fails
      // closed exactly like a family entry — missing, directory and
      // non-executable claims all exit 2 with the same message shape.
      for (const bad of [missing, dir, nonExe]) {
        writeFileSync(
          config,
          JSON.stringify({
            plugins: [{ package: ourBuild, options: { harnesses: { antigravity: { bin: bad } } } }],
          }),
        )
        const r = run(["--check", "--project", f.project], envFor(f))
        expect(r.code).toBe(2)
        expect(r.err).toContain("harnesses.antigravity.bin")
        expect(r.err).toContain("is not a regular executable file")
      }

      // Path-spelled relative specs resolve against the config directory —
      // a `.local-builds/<sha>`-style sibling of the project config.
      writeFileSync(
        config,
        JSON.stringify({
          plugins: [{ package: "../ourbuild", options: { harnesses: { antigravity: { bin: missing } } } }],
        }),
      )
      const rel = run(["--check", "--project", f.project], envFor(f))
      expect(rel.code).toBe(2)
      expect(rel.err).toContain("harnesses.antigravity.bin")

      // A valid claim on a file:// path entry satisfies the harness: the
      // false "no usable antigravity" warning disappears.
      writeFileSync(
        config,
        JSON.stringify({
          plugins: [{ package: `file://${ourBuild}`, options: { harnesses: { antigravity: { bin: agyExe } } } }],
        }),
      )
      const ok = run(["--check", "--project", f.project], envFor(f))
      expect(ok.code).toBe(0)
      expect(ok.err).not.toContain("no usable antigravity")
      expect(ok.out).toContain(`antigravity ${agyExe}`)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-old-name-path-claims: a path entry resolving to a historical-name install is still this plugin", () => {
    const f = fixture("old-name-claims")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const agyExe = exe(f.root, AGY_CMD)
      const config = join(f.project, "opencode.json")
      // A snapshot or checkout of a pre-rename build: package.json carries
      // the old distribution name this installer's name-spelled path already
      // accepts, so its options get the same fail-closed claim validation.
      const oldBuild = join(f.root, "oldbuild")
      mkdirSync(oldBuild)
      writeFileSync(join(oldBuild, "package.json"), JSON.stringify({ name: "hivemind-steward-oc-devin", version: "0.5.0" }))
      const missing = join(f.root, "absent-agy")

      writeFileSync(
        config,
        JSON.stringify({
          plugins: [{ package: oldBuild, options: { harnesses: { antigravity: { bin: missing } } } }],
        }),
      )
      const bad = run(["--check", "--project", f.project], envFor(f))
      expect(bad.code).toBe(2)
      expect(bad.err).toContain("harnesses.antigravity.bin")
      expect(bad.err).toContain("is not a regular executable file")

      // A valid claim on the old-name path satisfies the harness exactly
      // like a current-name path.
      writeFileSync(
        config,
        JSON.stringify({
          plugins: [{ package: oldBuild, options: { harnesses: { antigravity: { bin: agyExe } } } }],
        }),
      )
      const ok = run(["--check", "--project", f.project], envFor(f))
      expect(ok.code).toBe(0)
      expect(ok.out).toContain(`antigravity ${agyExe}`)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-foreign-path-claims: unrelated or unresolvable path entries keep their options unscanned", () => {
    const f = fixture("foreign-claims")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const missing = join(f.root, "absent-agy")
      const config = join(f.project, "opencode.json")
      const badOptions = { harnesses: { antigravity: { bin: missing } } }

      // A path entry resolving to a DIFFERENT package is foreign: its bogus
      // claims are never validated, so the outcome is the ordinary missing
      // warning — never a fail-closed claim error on someone else's options.
      const otherBuild = join(f.root, "otherbuild")
      mkdirSync(otherBuild)
      writeFileSync(join(otherBuild, "package.json"), JSON.stringify({ name: "other-plugin" }))
      writeFileSync(config, JSON.stringify({ plugins: [{ package: otherBuild, options: badOptions }] }))
      const foreign = run(["--check", "--project", f.project], envFor(f))
      expect(foreign.code).toBe(0)
      expect(foreign.err).toContain("no usable antigravity")
      expect(foreign.err).not.toContain("is not a regular executable file")

      // An unresolvable path spec and a path whose package.json does not
      // parse are equally foreign — no crash, no claim scan.
      const broken = join(f.root, "brokenbuild")
      mkdirSync(broken)
      writeFileSync(join(broken, "package.json"), "{ not json")
      for (const spec of [join(f.root, "ghost-build"), broken]) {
        writeFileSync(config, JSON.stringify({ plugins: [{ package: spec, options: badOptions }] }))
        const r = run(["--check", "--project", f.project], envFor(f))
        expect(r.code).toBe(0)
        expect(r.err).toContain("no usable antigravity")
        expect(r.err).not.toContain("is not a regular executable file")
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-spec-value-guard: --spec without a value fails closed and writes nothing", () => {
    const f = fixture("spec-guard")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      for (const args of [
        ["--project", f.project, "--spec"],
        ["--project", f.project, "--spec", "--check"],
        ["--project", f.project, "--spec", ""],
      ]) {
        const r = run(args, envFor(f))
        expect(r.code).toBe(3)
        expect(r.err).toContain("--spec")
        expect(existsSync(join(f.project, "opencode.json"))).toBe(false)
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-preserves-jsonc-comments: comments, formatting and custom keys survive the update", () => {
    const f = fixture("jsonc")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const config = join(f.project, "opencode.json")
      const original = `{
  // project plugin wiring — do not lose this comment
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "other-plugin", // teammate plugin, keep
    "-third-party-disabled"
  ],
  "provider": {
    "custom": { "models": {} } // unrelated block
  },
}
`
      writeFileSync(config, original)
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)

      const updated = readFileSync(config, "utf8")
      expect(updated).toContain("// project plugin wiring — do not lose this comment")
      expect(updated).toContain("// teammate plugin, keep")
      expect(updated).toContain('"provider"')
      expect(updated).toContain('"custom"')
      expect(pluginsOf(config)).toEqual(["other-plugin", "-third-party-disabled", "hmoc-steward-acp"])

      // Re-running is idempotent: already configured, file bytes unchanged.
      const r2 = run(["--project", f.project], envFor(f))
      expect(r2.code).toBe(0)
      expect(r2.out).toContain("already configured")
      expect(readFileSync(config, "utf8")).toBe(updated)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-append-byte-surgical: the spec append inserts only its own bytes — prior entries, comments and formatting keep theirs", () => {
    const f = fixture("surgical")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const config = join(f.project, "opencode.json")
      const original = `{
  // reviewed wiring — keep verbatim
  "plugins": [
    "other-plugin",
    {  "package":   "foreign-obj", "options": { "x":  1 }  }
    // a note that must stay put
  ],
  "model": "m",
}
`
      writeFileSync(config, original)
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)
      const updated = readFileSync(config, "utf8")
      // The document splits at the insertion point: every byte through the
      // last entry's end and every byte from the trailing comment onward is
      // unchanged — only a comma plus the spec text was inserted.
      const splitAt = original.indexOf("\n    // a note")
      const head = original.slice(0, splitAt)
      const tail = original.slice(splitAt)
      expect(updated.startsWith(head)).toBe(true)
      expect(updated.endsWith(tail)).toBe(true)
      const inserted = updated.slice(head.length, updated.length - tail.length)
      const appended: unknown = JSON.parse(`[${inserted.replace(/^\s*,/, "")}]`)
      expect(appended).toEqual(["hmoc-steward-acp"])
      expect(pluginsOf(config)).toEqual([
        "other-plugin",
        { package: "foreign-obj", options: { x: 1 } },
        "hmoc-steward-acp",
      ])

      // Re-running is idempotent: already configured, file bytes unchanged.
      const rAgain = run(["--project", f.project], envFor(f))
      expect(rAgain.code).toBe(0)
      expect(rAgain.out).toContain("already configured")
      expect(readFileSync(config, "utf8")).toBe(updated)

      // A compact document: the whole file used to be re-printed — now only
      // the comma plus the spec is inserted after the last element.
      const compact = `{ "plugins": ["other-plugin"], "model": "m" }`
      writeFileSync(config, compact)
      const r2 = run(["--project", f.project], envFor(f))
      expect(r2.code).toBe(0)
      const compactUpdated = readFileSync(config, "utf8")
      const compactHead = `{ "plugins": ["other-plugin"`
      const compactTail = `], "model": "m" }`
      expect(compactUpdated.startsWith(compactHead)).toBe(true)
      // atomicConfigWrite's trailing-newline normalization is the persistence
      // boundary's own, outside the byte-preservation claim.
      expect(compactUpdated.endsWith(`${compactTail}\n`)).toBe(true)
      const compactInserted = compactUpdated.slice(
        compactHead.length,
        compactUpdated.length - compactTail.length - 1,
      )
      const compactAppended: unknown = JSON.parse(`[${compactInserted.replace(/^\s*,\s*/, "")}]`)
      expect(compactAppended).toEqual(["hmoc-steward-acp"])

      // An empty array still inserts only the spec text.
      writeFileSync(config, `{ "plugins": [] }`)
      expect(run(["--project", f.project], envFor(f)).code).toBe(0)
      expect(readFileSync(config, "utf8")).toBe(`{ "plugins": ["hmoc-steward-acp"] }\n`)

      // A plugins-absent document: the property append must not reflow the
      // existing last property either — compact and multi-line alike.
      writeFileSync(config, `{ "model": "m" }`)
      expect(run(["--project", f.project], envFor(f)).code).toBe(0)
      const bareUpdated = readFileSync(config, "utf8")
      expect(bareUpdated.startsWith(`{ "model": "m"`)).toBe(true)
      expect(bareUpdated.endsWith(" }\n")).toBe(true)
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])
      const multilineBare = `{
  "model": "m",
}
`
      writeFileSync(config, multilineBare)
      expect(run(["--project", f.project], envFor(f)).code).toBe(0)
      const bareHead = multilineBare.slice(0, multilineBare.indexOf("\n}"))
      expect(readFileSync(config, "utf8").startsWith(bareHead)).toBe(true)
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])

      // Duplicate plugins keys: parse reads last-wins, so the append lands
      // in the LAST array and the stale first key keeps its bytes. A stale
      // non-array first key is inert under the same last-wins read.
      const dupes = `{
  "plugins": ["stale-first"],
  "plugins": [
    "other-plugin",
  ],
  "model": "m",
}
`
      writeFileSync(config, dupes)
      const rd = run(["--project", f.project], envFor(f))
      expect(rd.code).toBe(0)
      const dupesUpdated = readFileSync(config, "utf8")
      const dupSplit = dupes.indexOf(`,\n  ],\n  "model"`)
      const dupHead = dupes.slice(0, dupSplit)
      const dupTail = dupes.slice(dupSplit)
      expect(dupesUpdated.startsWith(dupHead)).toBe(true)
      expect(dupesUpdated.endsWith(dupTail)).toBe(true)
      const dupInserted = dupesUpdated.slice(dupHead.length, dupesUpdated.length - dupTail.length)
      const dupAppended: unknown = JSON.parse(`[${dupInserted.replace(/^\s*,/, "")}]`)
      expect(dupAppended).toEqual(["hmoc-steward-acp"])
      expect(pluginsOf(config)).toEqual(["other-plugin", "hmoc-steward-acp"])
      const staleNonArray = `{ "plugins": "nope", "plugins": ["other-plugin"] }`
      writeFileSync(config, staleNonArray)
      const rs = run(["--project", f.project], envFor(f))
      expect(rs.code).toBe(0)
      const staleUpdated = readFileSync(config, "utf8")
      const staleHead = `{ "plugins": "nope", "plugins": ["other-plugin"`
      const staleTail = `] }`
      expect(staleUpdated.startsWith(staleHead)).toBe(true)
      expect(staleUpdated.endsWith(`${staleTail}\n`)).toBe(true)
      expect(pluginsOf(config)).toEqual(["other-plugin", "hmoc-steward-acp"])

      // A non-array plugins value — single or last-wins — refuses closed:
      // non-zero exit, file bytes untouched.
      for (const broken of [`{ "plugins": "nope" }`, `{ "plugins": ["a"], "plugins": "nope" }`]) {
        writeFileSync(config, broken)
        const rb = run(["--project", f.project], envFor(f))
        expect(rb.code).toBe(3)
        expect(readFileSync(config, "utf8")).toBe(broken)
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-malformed-jsonc-fail-closed: malformed config aborts and leaves the file untouched", () => {
    const f = fixture("malformed")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const config = join(f.project, "opencode.json")
      const broken = '{ "plugins": ["x",'
      writeFileSync(config, broken)
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(3)
      expect(readFileSync(config, "utf8")).toBe(broken)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-upgrade-preserves-options: old family adds migrate to the requested spec; remove directives are frozen", () => {
    const f = fixture("upgrade")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const agyExe = exe(f.root, AGY_CMD)
      const config = join(f.project, "opencode.json")
      writeFileSync(
        config,
        JSON.stringify(
          {
            plugins: [
              "hivemind-steward-oc-devin",
              {
                package: "github:shynlee04/hivemind-steward-oc-devin",
                options: { antigravity_bin: agyExe, custom_opt: { a: 1 } },
              },
              "-hmoc-steward-acp",
              "unrelated-plugin",
              { package: "unrelated-obj", options: { x: 1 } },
              "-unrelated-plugin",
            ],
          },
          null,
          2,
        ),
      )

      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)
      // The options-bearing object survives the family upgrade; the plain
      // migrated string converges into it. Minus selectors are plugin-ID
      // directives on this host — the registration id stays
      // byte-identical, and unrelated entries are untouched.
      const result = pluginsOf(config)
      expect(result).toEqual([
        { package: "hmoc-steward-acp", options: { antigravity_bin: agyExe, custom_opt: { a: 1 } } },
        "-hmoc-steward-acp",
        "unrelated-plugin",
        { package: "unrelated-obj", options: { x: 1 } },
        "-unrelated-plugin",
      ])
      // Projected with the host's real remove-by-id semantics: the migrated
      // add enables the id, the remove then disables it — net disabled.
      expect(projectEnabled(result)).toBe(false)

      // A disabled install is never re-enabled: pure disable list stays
      // byte-identical, no new spec is appended — under --force too.
      for (const disabledOnly of ['{ "plugins": ["-hmoc-steward-acp"] }', '{ "plugins": ["-hivemind-steward-oc-devin"] }']) {
        writeFileSync(config, disabledOnly)
        const r2 = run(["--project", f.project], envFor(f))
        expect(r2.code).toBe(0)
        expect(readFileSync(config, "utf8")).toBe(disabledOnly)
        const r3 = run(["--project", f.project, "--force"], envFor(f))
        expect(r3.code).toBe(0)
        expect(readFileSync(config, "utf8")).toBe(disabledOnly)
      }

      // Order interleaving: remove-then-add enables the id (the add loads the
      // plugin), so migration runs and no extra spec is appended.
      writeFileSync(config, JSON.stringify({ plugins: ["-hmoc-steward-acp", "hivemind-steward-oc-devin"] }))
      const r4 = run(["--project", f.project], envFor(f))
      expect(r4.code).toBe(0)
      const result4 = pluginsOf(config)
      expect(result4).toEqual(["-hmoc-steward-acp", "hmoc-steward-acp"])
      expect(projectEnabled(result4)).toBe(true)

      // An unknown explicit --spec is used verbatim and triggers no family
      // migration: the old entry stays, the spec is appended.
      writeFileSync(
        config,
        JSON.stringify({ plugins: ["hivemind-steward-oc-devin", "unrelated-plugin"] }),
      )
      const r5 = run(["--project", f.project, "--spec", "file:../local-checkout"], envFor(f))
      expect(r5.code).toBe(0)
      expect(pluginsOf(config)).toEqual(["hivemind-steward-oc-devin", "unrelated-plugin", "file:../local-checkout"])
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-duplicate-collapse-or-conflict: identical adds converge once, divergent options fail closed", () => {
    const f = fixture("dupes")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const agyExe = exe(f.root, AGY_CMD)
      const config = join(f.project, "opencode.json")

      // An options object followed by identical bare adds: the middle dups
      // collapse, but the trailing bare add is the host's runtime winner
      // (target-keyed last-wins), so it stays — converging to the object
      // would silently apply options the host would not use. Comments and
      // indentation on the kept structure survive the removals.
      const original = `{
    "plugins": [
      // this documents the kept survivor
      {
        "package": "hivemind-steward-oc-devin", // object form, keep
        "options": { "antigravity_bin": ${JSON.stringify(agyExe)} }
      },
      "hivemind-steward-oc-devin",
      "hivemind-steward-oc-devin",
      "hivemind-steward-oc-devin"
    ]
}
`
      writeFileSync(config, original)
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)
      const updated = readFileSync(config, "utf8")
      expect(updated).toContain("// this documents the kept survivor")
      expect(updated).toContain("// object form, keep")
      expect(updated).toContain("    \"plugins\":") // indent preserved
      expect(pluginsOf(config)).toEqual([
        { package: "hmoc-steward-acp", options: { antigravity_bin: agyExe } },
        "hmoc-steward-acp",
      ])

      // The converged file is idempotent: a second run writes nothing.
      const r2 = run(["--project", f.project], envFor(f))
      expect(r2.code).toBe(0)
      expect(r2.out).toContain("already configured")
      expect(readFileSync(config, "utf8")).toBe(updated)

      // Trailing comments on KEPT entries survive middle and last-element
      // removals; only comments physically on dropped lines die.
      const commented = `{
    "plugins": [
      "hivemind-steward-oc-devin", // on the kept first
      // lead comment before the middle duplicate
      "hivemind-steward-oc-devin",
      "other-plugin", // trailing on the survivor before the last dup
      "hivemind-steward-oc-devin" // on the dropped last
    ]
}
`
      writeFileSync(config, commented)
      const rc = run(["--project", f.project], envFor(f))
      expect(rc.code).toBe(0)
      const commentedOut = readFileSync(config, "utf8")
      expect(commentedOut).toContain("// on the kept first")
      expect(commentedOut).toContain("// lead comment before the middle duplicate")
      expect(commentedOut).toContain("// trailing on the survivor before the last dup")
      expect(commentedOut).not.toContain("// on the dropped last")
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp", "other-plugin"])
      const rc2 = run(["--project", f.project], envFor(f))
      expect(rc2.code).toBe(0)
      expect(readFileSync(config, "utf8")).toBe(commentedOut)

      // Divergent options on the same target need a human decision: fail
      // closed with the file byte-identical, never pick a quiet winner.
      const conflicting = JSON.stringify(
        {
          plugins: [
            { package: "hivemind-steward-oc-devin", options: { antigravity_bin: agyExe } },
            { package: "hmoc-steward-acp", options: { delegate_model: "x" } },
          ],
        },
        null,
        2,
      )
      writeFileSync(config, conflicting)
      const r3 = run(["--project", f.project], envFor(f))
      expect(r3.code).toBe(3)
      expect(r3.err).toContain("hmoc-steward-acp")
      expect(readFileSync(config, "utf8")).toBe(conflicting)

      // A pinned new-family form next to an old literal is ambiguous:
      // migrating the old entry would add a SECOND distinct spec that loads
      // the same frozen plugin id — the host's "Duplicate plugin ID" fault
      // where the pin keeps boot order and the requested spec fails. The
      // installer must refuse byte-identical instead of selecting a version.
      const mixed = JSON.stringify({ plugins: ["hmoc-steward-acp@0.0.9", "hivemind-steward-oc-devin"] })
      writeFileSync(config, mixed)
      const r4 = run(["--project", f.project], envFor(f))
      expect(r4.code).toBe(3)
      expect(readFileSync(config, "utf8")).toBe(mixed)
      // Fixture-side proof of why: two distinct specs of this family produce
      // a duplicate-id load, while a bare active PLUGIN_ID after a pin is an
      // id-select of the already-loaded plugin.
      expect(hostLoad(["hmoc-steward-acp@0.0.9", "hivemind-steward-oc-devin"]).duplicateId).toBe(true)
      expect(hostLoad(["hmoc-steward-acp@0.0.9", "hmoc-steward-acp"])).toEqual({
        enabled: true,
        duplicateId: false,
      })
      // Reversed order refuses identically.
      const mixedRev = JSON.stringify({ plugins: ["hivemind-steward-oc-devin", "hmoc-steward-acp@0.0.9"] })
      writeFileSync(config, mixedRev)
      const r5 = run(["--project", f.project], envFor(f))
      expect(r5.code).toBe(3)
      expect(readFileSync(config, "utf8")).toBe(mixedRev)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-remove-barrier-adds: adds across a matching remove are load-bearing, never deduped", () => {
    const f = fixture("barrier")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const config = join(f.project, "opencode.json")

      // add – remove – add: the trailing add re-enables the plugin id, so
      // identical spec adds across a matching remove are not duplicates.
      writeFileSync(
        config,
        JSON.stringify({
          plugins: ["hivemind-steward-oc-devin", "-hmoc-steward-acp", "hivemind-steward-oc-devin"],
        }),
      )
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)
      const res = pluginsOf(config)
      expect(res).toEqual(["hmoc-steward-acp", "-hmoc-steward-acp", "hmoc-steward-acp"])
      expect(hostLoad(res)).toEqual({ enabled: true, duplicateId: false })

      // Multiple barriers including a wildcard: every surviving op is
      // load-bearing, nothing may change — byte-identical no-op run.
      const barriers = JSON.stringify({
        plugins: [
          { package: "hmoc-steward-acp", options: { keep: 1 } },
          "-*",
          "hmoc-steward-acp",
          "-hmoc-steward-acp",
          "hmoc-steward-acp",
        ],
      })
      writeFileSync(config, barriers)
      const r2 = run(["--project", f.project], envFor(f))
      expect(r2.code).toBe(0)
      expect(readFileSync(config, "utf8")).toBe(barriers)
      expect(hostLoad(JSON.parse(barriers).plugins)).toEqual({ enabled: true, duplicateId: false })

      // A remove that does not match our id is not a barrier: plain
      // duplicates around it still collapse.
      writeFileSync(
        config,
        JSON.stringify({
          plugins: ["hivemind-steward-oc-devin", "-other-plugin", "hivemind-steward-oc-devin"],
        }),
      )
      const r3 = run(["--project", f.project], envFor(f))
      expect(r3.code).toBe(0)
      const res3 = pluginsOf(config)
      expect(res3).toEqual(["hmoc-steward-acp", "-other-plugin"])
      expect(hostLoad(res3).enabled).toBe(true)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer-owned-temp-sidecar: a foreign opencode.json.tmp survives the write", () => {
    const f = fixture("sidecar")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const config = join(f.project, "opencode.json")
      const sidecar = join(f.project, "opencode.json.tmp")
      writeFileSync(config, "{}")
      writeFileSync(sidecar, "foreign sidecar — never mine")
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)
      expect(readFileSync(sidecar, "utf8")).toBe("foreign sidecar — never mine")
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp"])
      // No owned temp is left behind after a successful rename.
      expect(readdirSync(f.project).sort()).toEqual(["opencode.json", "opencode.json.tmp"])
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer detects no Harness only through the manual --force route", () => {
    const f = fixture("no-harness")
    try {
      opencodeStub(f.bin)
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(2)
      expect(r.err).toContain("--force")
      expect(r.err).toContain("no `agy` on PATH")
      expect(r.err).toContain("no ~/.local/bin/agy")

      const forced = run(["--project", f.project, "--force"], envFor(f))
      expect(forced.code).toBe(0)
      expect(pluginsOf(join(f.project, "opencode.json"))).toEqual(["hmoc-steward-acp"])
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("installer next-steps names the canonical activation surface, never a session restart", () => {
    const f = fixture("next-steps")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const r = run(["--project", f.project], envFor(f))
      expect(r.code).toBe(0)
      expect(r.out).not.toContain("/hivemind-settings")
      expect(r.out).not.toContain("/hivemind-setup")
      expect(r.out).toContain("Reload configuration")
      expect(r.out).toContain("opencode reload")
      expect(r.out).not.toMatch(/session reload/i)
      expect(r.out).not.toMatch(/reload your OpenCode session/i)
      expect(r.out).toContain("unwatched local dependencies")
      expect(r.out).toContain("cursor (`grok login` / `cursor-agent login`)")
      expect(r.out).not.toMatch(/restart OpenCode/i)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)
})
