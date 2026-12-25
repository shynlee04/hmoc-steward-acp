import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "jsonc-parser"
import { isWindowsPlatform, pathFor, resolveCrossOsEnv } from "../src/cross-os-platform"
import { planInstallerPluginEntries, resolveInstallerConfigPath } from "../src/installer-config-scope.mjs"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"

const INSTALLER = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))

describe("installer config discovery", () => {
  test("project discovery prefers existing .opencode jsonc then json then root jsonc then root json and defaults to new root json", () => {
    const scope = "/fixture/project"
    const resolve = (existing: readonly string[], project = true): string => {
      const files = new Set(existing.map((entry) => join(scope, entry)))
      return resolveInstallerConfigPath(scope, (candidate: string) => files.has(candidate), project)
    }
    expect(resolve([])).toBe(join(scope, "opencode.json"))
    expect(resolve(["opencode.json"])).toBe(join(scope, "opencode.json"))
    expect(resolve(["opencode.json", "opencode.jsonc"])).toBe(join(scope, "opencode.jsonc"))
    expect(resolve(["opencode.json", "opencode.jsonc", ".opencode/opencode.json"])).toBe(join(scope, ".opencode/opencode.json"))
    expect(resolve([".opencode/opencode.jsonc", ".opencode/opencode.json", "opencode.jsonc", "opencode.json"]))
      .toBe(join(scope, ".opencode/opencode.jsonc"))
  }, INSTALLER_TIMEOUT_MS)

  test("global discovery ignores .opencode and prefers root jsonc then root json", () => {
    const scope = "/fixture/global"
    const resolve = (existing: readonly string[]): string => {
      const files = new Set(existing.map((entry) => join(scope, entry)))
      return resolveInstallerConfigPath(scope, (candidate: string) => files.has(candidate), false)
    }
    expect(resolve([".opencode/opencode.jsonc", ".opencode/opencode.json"])).toBe(join(scope, "opencode.json"))
    expect(resolve([".opencode/opencode.jsonc", "opencode.json", "opencode.jsonc"])).toBe(join(scope, "opencode.jsonc"))
    expect(resolve(["opencode.json"])).toBe(join(scope, "opencode.json"))
  }, INSTALLER_TIMEOUT_MS)

  test("windows discovery honors .opencode and root jsonc/json precedence with win32 separators", () => {
    const win = pathFor("win32")
    const projectScope = "C:\\Users\\dev\\project"
    const resolveProject = (existing: readonly string[]): string => {
      const files = new Set(existing.map((entry) => win.join(projectScope, ...entry.split("/"))))
      return resolveInstallerConfigPath(projectScope, (candidate: string) => files.has(candidate), true, "win32")
    }
    expect(resolveProject([])).toBe("C:\\Users\\dev\\project\\opencode.json")
    expect(resolveProject(["opencode.json", "opencode.jsonc"])).toBe("C:\\Users\\dev\\project\\opencode.jsonc")
    expect(resolveProject(["opencode.jsonc", ".opencode/opencode.json"])).toBe("C:\\Users\\dev\\project\\.opencode\\opencode.json")
    expect(resolveProject([".opencode/opencode.jsonc", ".opencode/opencode.json", "opencode.jsonc"]))
      .toBe("C:\\Users\\dev\\project\\.opencode\\opencode.jsonc")

    const globalScope = "C:\\Users\\dev\\.config\\opencode"
    const resolveGlobal = (existing: readonly string[]): string => {
      const files = new Set(existing.map((entry) => win.join(globalScope, ...entry.split("/"))))
      return resolveInstallerConfigPath(globalScope, (candidate: string) => files.has(candidate), false, "win32")
    }
    expect(resolveGlobal([".opencode/opencode.jsonc", "opencode.json"])).toBe("C:\\Users\\dev\\.config\\opencode\\opencode.json")
    expect(resolveGlobal([".opencode/opencode.jsonc", "opencode.jsonc", "opencode.json"]))
      .toBe("C:\\Users\\dev\\.config\\opencode\\opencode.jsonc")
  }, INSTALLER_TIMEOUT_MS)

  test("post-barrier bare-ID re-enable matches only the active pluginId", () => {
    const matching = planInstallerPluginEntries(
      ["hmoc-steward-acp@0.8.1", "-hmoc-steward-acp", "hmoc-steward-acp"],
      "hmoc-steward-acp",
      "hmoc-steward-acp",
    )
    expect(matching.ok).toBe(true)
    if (matching.ok) {
      expect(matching.blocked).toBe(false)
      expect(matching.covered).toBe(true)
    }

    const mismatched = planInstallerPluginEntries(
      ["hmoc-steward-acp@0.8.1", "-hmoc-steward-acp", "hivemind-steward-oc-devin"],
      "hmoc-steward-acp",
      "hmoc-steward-acp",
    )
    expect(mismatched).toEqual({
      ok: false,
      kind: "multiple-specs",
      specs: ["hmoc-steward-acp@0.8.1", "hmoc-steward-acp"],
    })
  }, INSTALLER_TIMEOUT_MS)
})

const IS_WIN = isWindowsPlatform(resolveCrossOsEnv().platform)

const fixture = (label: string) => {
  const root = mkdtempSync(join(tmpdir(), `installer-scope-${label}-`))
  const dirs = {
    bin: join(root, "bin"),
    home: join(root, "home"),
    xdgConfig: join(root, "xdg-config"),
    xdgData: join(root, "xdg-data"),
    project: join(root, "project"),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const exe = (name: string, versionLine: string): void => {
    const file = join(dirs.bin, IS_WIN ? `${name}.cmd` : name)
    writeFileSync(
      file,
      IS_WIN ? `@echo off\r\necho ${versionLine}\r\n` : `#!/bin/sh\necho '${versionLine}'\n`,
      IS_WIN ? undefined : { mode: 0o755 },
    )
  }
  exe("opencode", "2.1.4")
  exe("devin", "devin 3000.12.43")
  const env: Record<string, string> = {
    PATH: dirs.bin,
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_DATA_HOME: dirs.xdgData,
    ...(IS_WIN && process.env["SystemRoot"] ? { SystemRoot: process.env["SystemRoot"] } : {}),
    ...(IS_WIN && process.env["ComSpec"] ? { ComSpec: process.env["ComSpec"] } : {}),
  }
  return {
    ...dirs,
    root,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const pluginsOf = (configPath: string): unknown => {
  const parsed: unknown = parse(readFileSync(configPath, "utf8"), [], { allowTrailingComma: true })
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "plugins" in parsed ? parsed.plugins : undefined
}

const run = (args: string[], env: Record<string, string>) => {
  const result = spawnSync(process.execPath, [INSTALLER, ...args], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: INSTALLER_TIMEOUT_MS - 2000,
  })
  return { code: result.status ?? -1, out: result.stdout ?? "", err: result.stderr ?? "" }
}

describe("installer config selection and disable selectors", () => {
  test("edits an existing nested jsonc config and leaves the root config untouched", () => {
    const f = fixture("nested")
    try {
      const nested = join(f.project, ".opencode", "opencode.jsonc")
      const root = join(f.project, "opencode.json")
      mkdirSync(join(f.project, ".opencode"), { recursive: true })
      writeFileSync(nested, "// nested config\n{ \"plugins\": [] }\n")
      writeFileSync(root, "{\n  \"plugins\": []\n}\n")
      const beforeRoot = readFileSync(root, "utf8")
      const result = run(["--project", f.project], f.env)
      expect(result.code, result.err).toBe(0)
      expect(pluginsOf(nested)).toEqual(["hmoc-steward-acp"])
      expect(readFileSync(root, "utf8")).toBe(beforeRoot)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("creates root opencode.json when no config exists", () => {
    const f = fixture("fallback")
    try {
      const result = run(["--project", f.project], f.env)
      expect(result.code, result.err).toBe(0)
      const root = join(f.project, "opencode.json")
      expect(existsSync(root)).toBe(true)
      expect(pluginsOf(root)).toEqual(["hmoc-steward-acp"])
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  for (const selector of ["-hmoc-steward-acp", "-hivemind-steward-oc-devin"]) {
    test(`honors the ${selector} disable selector with and without --force and without rewriting config bytes`, () => {
      const f = fixture("disable")
      try {
        const config = join(f.project, "opencode.json")
        const original = JSON.stringify({ plugins: [selector] }, null, 2) + "\n"
        writeFileSync(config, original)
        for (const args of [["--project", f.project], ["--project", f.project, "--force"]]) {
          const result = run(args, f.env)
          expect(result.code, result.err).toBe(0)
          expect(result.out).toContain("disabled")
          expect(result.out).toContain("remove")
          expect(readFileSync(config, "utf8")).toBe(original)
        }
        const covered = JSON.stringify({ plugins: ["hmoc-steward-acp", selector] }, null, 2) + "\n"
        writeFileSync(config, covered)
        const coveredResult = run(["--project", f.project], f.env)
        expect(coveredResult.code, coveredResult.err).toBe(0)
        expect(coveredResult.out).toContain("disabled")
        expect(readFileSync(config, "utf8")).toBe(covered)
      } finally {
        f.cleanup()
      }
    }, INSTALLER_TIMEOUT_MS)
  }

  test("a later add after a disable barrier is not blocked and leaves bytes unchanged", () => {
    const f = fixture("barrier")
    try {
      const config = join(f.project, "opencode.json")
      const original = JSON.stringify({ plugins: ["hmoc-steward-acp", "-hmoc-steward-acp", "hmoc-steward-acp"] }, null, 2) + "\n"
      writeFileSync(config, original)
      const result = run(["--project", f.project], f.env)
      expect(result.code, result.err).toBe(0)
      expect(result.out).toContain("already configured")
      expect(result.out).not.toContain("disabled")
      expect(readFileSync(config, "utf8")).toBe(original)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("migrating a legacy disabled install rewrites the spec in place and reports disabled without configured", () => {
    const f = fixture("written-disabled")
    try {
      const config = join(f.project, "opencode.json")
      writeFileSync(config, JSON.stringify({ plugins: ["hivemind-steward-oc-devin", "-hivemind-steward-oc-devin"] }, null, 2) + "\n")
      const result = run(["--project", f.project], f.env)
      expect(result.code, result.err).toBe(0)
      expect(pluginsOf(config)).toEqual(["hmoc-steward-acp", "-hivemind-steward-oc-devin"])
      expect(result.out).toContain("disabled")
      expect(result.out).not.toContain("configured")
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("pinned spec + disable barrier + bare plugin-ID re-enable selector honors active PLUGIN_ID", () => {
    const f = fixture("pinned-reenable")
    try {
      const config = join(f.project, "opencode.json")
      const validReenable = JSON.stringify({ plugins: ["hmoc-steward-acp@0.8.1", "-hmoc-steward-acp", "hmoc-steward-acp"] }, null, 2) + "\n"
      writeFileSync(config, validReenable)
      const okResult = run(["--project", f.project], f.env)
      expect(okResult.code, okResult.err).toBe(0)
      expect(okResult.out).toContain("already configured")
      expect(okResult.out).not.toContain("disabled")
      expect(readFileSync(config, "utf8")).toBe(validReenable)

      // Post-barrier bare active PLUGIN_ID also re-enables after a legacy disable selector.
      const validLegacyBarrierReenable = JSON.stringify({ plugins: ["hmoc-steward-acp@0.8.1", "-hivemind-steward-oc-devin", "hmoc-steward-acp"] }, null, 2) + "\n"
      writeFileSync(config, validLegacyBarrierReenable)
      const okLegacyResult = run(["--project", f.project], f.env)
      expect(okLegacyResult.code, okLegacyResult.err).toBe(0)
      expect(okLegacyResult.out).toContain("already configured")
      expect(okLegacyResult.out).not.toContain("disabled")
      expect(readFileSync(config, "utf8")).toBe(validLegacyBarrierReenable)

      // A post-barrier bare legacy ID does not match active PLUGIN_ID ("hmoc-steward-acp") and fails closed with exit 3.
      const nonMatchingId = JSON.stringify({ plugins: ["hmoc-steward-acp@0.8.1", "-hmoc-steward-acp", "hivemind-steward-oc-devin"] }, null, 2) + "\n"
      writeFileSync(config, nonMatchingId)
      const mismatchResult = run(["--project", f.project], f.env)
      expect(mismatchResult.code).toBe(3)
      expect(readFileSync(config, "utf8")).toBe(nonMatchingId)

      // Distinct pinned versions across a barrier still fail closed (exit 3)
      const twoPins = JSON.stringify({ plugins: ["hmoc-steward-acp@0.8.1", "-hmoc-steward-acp", "hmoc-steward-acp@0.8.2"] }, null, 2) + "\n"
      writeFileSync(config, twoPins)
      const pinConflict = run(["--project", f.project], f.env)
      expect(pinConflict.code).toBe(3)
      expect(readFileSync(config, "utf8")).toBe(twoPins)

      // Post-barrier options object is a package add, not a bare ID selector -> still exits 3
      const objConflict = JSON.stringify({ plugins: ["hmoc-steward-acp@0.8.1", "-hmoc-steward-acp", { package: "hmoc-steward-acp", options: {} }] }, null, 2) + "\n"
      writeFileSync(config, objConflict)
      const objResult = run(["--project", f.project], f.env)
      expect(objResult.code).toBe(3)
      expect(readFileSync(config, "utf8")).toBe(objConflict)

      // Bare plugin-ID before any prior pinned spec is not a post-barrier re-enable -> still exits 3
      const preLoad = JSON.stringify({ plugins: ["-hmoc-steward-acp", "hmoc-steward-acp", "hmoc-steward-acp@0.8.1"] }, null, 2) + "\n"
      writeFileSync(config, preLoad)
      const preResult = run(["--project", f.project], f.env)
      expect(preResult.code).toBe(3)
      expect(readFileSync(config, "utf8")).toBe(preLoad)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("global scope selects the root global jsonc config and ignores nested .opencode", () => {
    const f = fixture("global")
    try {
      const globalDir = join(f.xdgConfig, "opencode")
      const nestedDir = join(globalDir, ".opencode")
      mkdirSync(nestedDir, { recursive: true })
      const rootJsonc = join(globalDir, "opencode.jsonc")
      const rootJson = join(globalDir, "opencode.json")
      const nested = join(nestedDir, "opencode.jsonc")
      writeFileSync(rootJsonc, "{\n  \"plugins\": []\n}\n")
      writeFileSync(rootJson, "{\n  \"plugins\": []\n}\n")
      writeFileSync(nested, "{\n  \"plugins\": []\n}\n")
      const beforeJson = readFileSync(rootJson, "utf8")
      const beforeNested = readFileSync(nested, "utf8")
      const result = run([], f.env)
      expect(result.code, result.err).toBe(0)
      expect(pluginsOf(rootJsonc)).toEqual(["hmoc-steward-acp"])
      expect(readFileSync(rootJson, "utf8")).toBe(beforeJson)
      expect(readFileSync(nested, "utf8")).toBe(beforeNested)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("L3 path-spec inspection walks up from entry files to nearest package.json and warns explicitly on ENOENT local specs", () => {
    const f = fixture("entry-file-walkup")
    try {
      const stewardRoot = join(f.root, "local-steward")
      const stewardDist = join(stewardRoot, "dist")
      const nestedForeignDist = join(stewardRoot, "node_modules", "other-plugin", "dist")
      mkdirSync(stewardDist, { recursive: true })
      mkdirSync(nestedForeignDist, { recursive: true })
      writeFileSync(join(stewardRoot, "package.json"), JSON.stringify({ name: "hmoc-steward-acp", version: "0.9.1" }))
      const stewardEntryJs = join(stewardDist, "index.js")
      const stewardEntryMjs = join(stewardRoot, "index.mjs")
      const stewardEntryTs = join(stewardRoot, "index.ts")
      writeFileSync(stewardEntryJs, "export default {}\n")
      writeFileSync(stewardEntryMjs, "export default {}\n")
      writeFileSync(stewardEntryTs, "export default {}\n")

      writeFileSync(join(stewardRoot, "node_modules", "other-plugin", "package.json"), JSON.stringify({ name: "other-plugin", version: "1.0.0" }))
      const foreignEntryJs = join(nestedForeignDist, "index.js")
      writeFileSync(foreignEntryJs, "export default {}\n")

      const config = join(f.project, "opencode.json")

      // 1. Entry file specs (dist/index.js, index.mjs, index.ts) walk up to Steward's package.json
      //    so options claims (like an invalid devin bin override) are recognized as Steward's own options.
      for (const entryPath of [stewardEntryJs, stewardEntryMjs, stewardEntryTs] as const) {
        writeFileSync(
          config,
          JSON.stringify({
            plugins: [
              {
                package: entryPath,
                options: { harnesses: { devin: { bin: join(f.root, "nonexistent-devin-from-entry") } } },
              },
            ],
          }) + "\n",
        )
        const res = run(["--project", f.project, "--check"], f.env)
        expect(res.code).toBe(2)
        expect(res.err).toContain("option harnesses.devin.bin")
        expect(res.err).toContain("is not a regular executable file")
      }

      // 2. Nested unrelated package inside Steward stops at its own package.json (NOT Steward), so its options are ignored.
      writeFileSync(
        config,
        JSON.stringify({
          plugins: [
            {
              package: foreignEntryJs,
              options: { harnesses: { devin: { bin: join(f.root, "nonexistent-foreign-devin") } } },
            },
          ],
        }) + "\n",
      )
      const foreignRes = run(["--project", f.project, "--check"], f.env)
      expect(foreignRes.code, foreignRes.err).toBe(0)
      expect(foreignRes.err).not.toContain("option harnesses.devin.bin")

      // 3. Missing/ENOENT local path spec emits an explicit diagnostic warning on stderr instead of silently swallowing ENOENT.
      const missingSpec = join(f.root, "missing-local-plugin", "dist", "index.js")
      writeFileSync(config, JSON.stringify({ plugins: [missingSpec] }) + "\n")
      const missingRes = run(["--project", f.project, "--check"], f.env)
      expect(missingRes.code, missingRes.err).toBe(0)
      expect(missingRes.err).toMatch(/warn:.*local plugin path spec/i)
      expect(missingRes.err).toContain("missing-local-plugin")
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("Pass-1 R2 (CS-SEC-02/03, L3): symlink containment, node_modules boundary stop, symlinked package.json refusal, and malformed file:// URI non-crash", () => {
    const f = fixture("r2-containment")
    try {
      const stewardRoot = join(f.root, "steward-pkg")
      const foreignRootNoPkg = join(f.root, "foreign-no-pkg")
      const foreignRootSymlinkPkg = join(f.root, "foreign-symlink-pkg")
      const nodeModulesNoPkg = join(stewardRoot, "node_modules", "foreign-pkg")
      mkdirSync(stewardRoot, { recursive: true })
      mkdirSync(foreignRootNoPkg, { recursive: true })
      mkdirSync(foreignRootSymlinkPkg, { recursive: true })
      mkdirSync(nodeModulesNoPkg, { recursive: true })

      const stewardPkgJson = join(stewardRoot, "package.json")
      writeFileSync(stewardPkgJson, JSON.stringify({ name: "hmoc-steward-acp", version: "0.9.2" }))

      // (a) File symlink inside Steward dir pointing to a foreign plugin outside Steward
      const foreignTarget = join(foreignRootNoPkg, "index.js")
      writeFileSync(foreignTarget, "export default {}\n")
      const linkInsideSteward = join(stewardRoot, "symlink-to-foreign.js")
      symlinkSync(foreignTarget, linkInsideSteward)

      // (b) Foreign plugin dir whose package.json is a symlink to Steward's package.json
      const foreignSymlinkEntry = join(foreignRootSymlinkPkg, "index.js")
      writeFileSync(foreignSymlinkEntry, "export default {}\n")
      symlinkSync(stewardPkgJson, join(foreignRootSymlinkPkg, "package.json"))

      // (c) File inside steward/node_modules/foreign-pkg/index.js with NO package.json in foreign-pkg
      const nodeModulesForeignEntry = join(nodeModulesNoPkg, "index.js")
      writeFileSync(nodeModulesForeignEntry, "export default {}\n")

      const config = join(f.project, "opencode.json")
      for (const candidate of [linkInsideSteward, foreignRootSymlinkPkg, foreignSymlinkEntry, nodeModulesForeignEntry] as const) {
        writeFileSync(
          config,
          JSON.stringify({
            plugins: [
              {
                package: candidate,
                options: { harnesses: { devin: { bin: join(f.root, "must-not-be-scanned-as-steward") } } },
              },
            ],
          }) + "\n",
        )
        const res = run(["--project", f.project, "--check"], f.env)
        expect(res.code, `candidate=${candidate}\n${res.err}`).toBe(0)
        expect(res.err).not.toContain("option harnesses.devin.bin")
      }

      // (d) Malformed file://%ZZ and file://other-host/foo entries in opencode.json never crash --check or install
      writeFileSync(config, JSON.stringify({ plugins: ["file://%ZZ", "file://other-host/foo"] }) + "\n")
      const checkMalformed = run(["--project", f.project, "--check"], f.env)
      expect(checkMalformed.code, checkMalformed.err).toBe(0)
      expect(checkMalformed.err).toContain("file://%ZZ")
      const installMalformed = run(["--project", f.project], f.env)
      expect(installMalformed.code, installMalformed.err).toBe(0)
      expect(pluginsOf(config)).toEqual(["file://%ZZ", "file://other-host/foo", "hmoc-steward-acp"])
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)
})
