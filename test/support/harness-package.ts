// Public-safe helpers for verifying the packed npm tarball, prod+peer-only
// subpath imports, Node-native detect modules, and bundle-to-descriptor parity.
// Must NEVER import private scripts (render-harness-descriptors, local-build,
// release-gate, check-baseline, etc.).
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import solid from "@opentui/solid/bun-plugin"

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm"

export const REPO_NODE_MODULES = dirname(
  dirname(Bun.resolveSync("jsonc-parser/package.json", REPO_ROOT)),
)

const SCRATCH_ROOT = (() => {
  const base = realpathSync(tmpdir())
  const oc = join(base, "opencode")
  return existsSync(oc) ? oc : base
})()

export const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export interface PackedHarnessFixture {
  readonly root: string
  readonly pkgDir: string
  readonly consumerDir: string
  readonly tarballPath: string
  readonly cleanup: () => void
}

const cleanPackEnv = (scratchRoot: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  const repoBin = resolve(REPO_NODE_MODULES, ".bin")
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(DOTENV|NPM_TOKEN|NPM_HMOC_|HMOC_PUBLIC_DEPLOY_KEY|GITHUB_TOKEN|GH_TOKEN|OPENAI_|ANTHROPIC_)/i.test(k)) {
      continue
    }
    env[k] = v
  }
  if (typeof env.PATH === "string") {
    env.PATH = env.PATH
      .split(delimiter)
      .filter((entry) => entry && resolve(entry) !== repoBin)
      .join(delimiter)
  }
  const npmCache = join(scratchRoot, "npm-cache")
  mkdirSync(npmCache, { recursive: true })
  env.NPM_CONFIG_CACHE = npmCache
  env.npm_config_cache = npmCache
  env.NPM_CONFIG_UPDATE_NOTIFIER = "false"
  env.npm_config_update_notifier = "false"
  return env
}

export const linkProdAndPeerOnly = (
  destNodeModules: string,
  sourceNodeModules: string,
  pkg: {
    readonly dependencies?: Readonly<Record<string, string>>
    readonly peerDependencies?: Readonly<Record<string, string>>
  },
): void => {
  mkdirSync(destNodeModules, { recursive: true })
  const visited = new Set<string>()
  const queue = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]
  while (queue.length > 0) {
    const name = queue.shift()!
    if (visited.has(name)) continue
    const segments = name.split("/")
    const srcPkgDir = join(sourceNodeModules, ...segments)
    const srcManifestPath = join(srcPkgDir, "package.json")
    if (!existsSync(srcManifestPath)) continue
    visited.add(name)
    const destPkgDir = join(destNodeModules, ...segments)
    mkdirSync(dirname(destPkgDir), { recursive: true })
    if (!existsSync(destPkgDir)) symlinkSync(srcPkgDir, destPkgDir, "dir")
    try {
      const manifestRaw: unknown = JSON.parse(readFileSync(srcManifestPath, "utf8"))
      if (!isPlainRecord(manifestRaw)) continue
      for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
        const table = manifestRaw[field]
        if (!isPlainRecord(table)) continue
        for (const dep of Object.keys(table)) {
          if (!visited.has(dep)) queue.push(dep)
        }
      }
    } catch {
      // Top-level dep is already linked; ignore unreadable third-party manifest.
    }
  }
}

const readPackageManifest = (dir: string): {
  readonly name: string
  readonly version: string
  readonly exports: Readonly<Record<string, string>>
  readonly dependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
} => {
  const raw: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
  if (!isPlainRecord(raw)) throw new Error("package.json must be an object")
  const name = raw["name"]
  const version = raw["version"]
  const exportsRaw = raw["exports"]
  if (typeof name !== "string" || typeof version !== "string" || !isPlainRecord(exportsRaw)) {
    throw new Error("package.json missing name, version, or exports")
  }
  const exportsMap: Record<string, string> = {}
  for (const [k, v] of Object.entries(exportsRaw)) {
    if (typeof v !== "string") throw new Error(`package.json exports[${k}] must be a string`)
    exportsMap[k] = v
  }
  const toStringRecord = (val: unknown): Readonly<Record<string, string>> | undefined => {
    if (!isPlainRecord(val)) return undefined
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(val)) {
      if (typeof v === "string") out[k] = v
    }
    return out
  }
  return {
    name,
    version,
    exports: exportsMap,
    dependencies: toStringRecord(raw["dependencies"]),
    peerDependencies: toStringRecord(raw["peerDependencies"]),
  }
}

export const packIsolatedConsumer = async (): Promise<PackedHarnessFixture> => {
  const root = mkdtempSync(join(SCRATCH_ROOT, "t69-pack-"))
  const stageDir = join(root, "stage")
  const packOut = join(root, "pack-out")
  const extractDir = join(root, "extract")
  const consumerDir = join(root, "consumer")
  mkdirSync(stageDir, { recursive: true })
  mkdirSync(packOut, { recursive: true })
  mkdirSync(extractDir, { recursive: true })
  mkdirSync(consumerDir, { recursive: true })

  // Copy public runtime surface into stageDir and build dist/tui.js there
  // without touching the working checkout or requiring private scripts.
  for (const rel of [
    "package.json",
    "index.ts",
    "tui.tsx",
    "native-delegate-provider.mjs",
    "README.md",
    "LICENSE",
    "SECURITY.md",
    "CHANGELOG.md",
    "src",
    "bin",
    "gui",
    "docs",
    "skills",
  ]) {
    const srcPath = join(REPO_ROOT, rel)
    if (existsSync(srcPath)) {
      cpSync(srcPath, join(stageDir, rel), { recursive: true })
    }
  }
  symlinkSync(REPO_NODE_MODULES, join(stageDir, "node_modules"), "dir")

  const tuiBuild = await Bun.build({
    entrypoints: [join(stageDir, "tui.tsx")],
    outdir: join(stageDir, "dist"),
    target: "bun",
    packages: "external",
    plugins: [solid],
  })
  if (!tuiBuild.success) {
    throw new AggregateError(tuiBuild.logs, "failed to build dist/tui.js in isolated stage")
  }
  rmSync(join(stageDir, "node_modules"), { force: true })

  const env = cleanPackEnv(root)
  const pack = spawnSync(NPM_BIN, ["pack", "--ignore-scripts", "--pack-destination", packOut], {
    cwd: stageDir,
    encoding: "utf8",
    env,
    timeout: 60_000,
  })
  if (pack.status !== 0) {
    throw new Error(`npm pack failed (${pack.status}): ${pack.stderr || pack.stdout}`)
  }
  const tgz = readdirSync(packOut).find((f) => f.endsWith(".tgz"))
  if (tgz === undefined) throw new Error("npm pack produced no tarball")
  const tarballPath = join(packOut, tgz)

  const untar = spawnSync("tar", ["-xzf", tarballPath, "-C", extractDir], {
    encoding: "utf8",
    timeout: 15_000,
  })
  if (untar.status !== 0) {
    throw new Error(`tar extract failed (${untar.status}): ${untar.stderr}`)
  }
  const pkgDir = join(extractDir, "package")
  const pkg = readPackageManifest(pkgDir)

  // Install ONLY production + peer dependencies (never devDependencies such as zod or @agentclientprotocol/sdk).
  linkProdAndPeerOnly(join(pkgDir, "node_modules"), REPO_NODE_MODULES, pkg)

  // Wire isolated consumer directory referencing the packed package strictly by its package name.
  mkdirSync(join(consumerDir, "node_modules"), { recursive: true })
  symlinkSync(pkgDir, join(consumerDir, "node_modules", pkg.name), "dir")
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({ name: "isolated-t69-consumer", version: "0.0.0", type: "module" }, null, 2),
  )

  return {
    root,
    pkgDir,
    consumerDir,
    tarballPath,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

export const validateExportTargetsOnDisk = (
  pkgDir: string,
  exportsMap: Readonly<Record<string, string>>,
): readonly string[] => {
  const missing: string[] = []
  for (const [subpath, target] of Object.entries(exportsMap)) {
    const abs = join(pkgDir, target.replace(/^\.\//, ""))
    if (!existsSync(abs)) {
      missing.push(`${subpath} -> ${target}`)
    }
  }
  return missing
}
