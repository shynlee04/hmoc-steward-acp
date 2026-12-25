import solid from "@opentui/solid/bun-plugin"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url))
const REQUIRED_MANIFEST_KEYS = ["id", "name", "version", "contract"] as const
const ALLOWED_MANIFEST_KEYS = new Set([
  "id", "name", "version", "contract", "description", "entry", "app", "os", "channels", "capabilities",
  "authors", "homepage", "license", "stores", "settings_search",
])
const MANIFEST_CAPABILITIES = new Set([
  "process", "network", "workspace-write", "terminal", "server-write", "servers", "secrets", "embeds",
  "windows", "microphone", "clipboard-read", "power", "server-rpc", "shaders",
])
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const CONTRACT_RE = /^\d+\.\d+$/
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/
const ENTRY_RE = /^[A-Za-z0-9_./-]+\.(?:js|jsx|ts|tsx)$/
const TOML_LINE_RE = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseManifestValue = (key: string, raw: string): unknown => {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') || trimmed.startsWith("[") || trimmed === "true" || trimmed === "false") {
    try {
      return JSON.parse(trimmed)
    } catch {
      throw new Error(`gui/plugin.toml: ${key} is not a valid TOML scalar`)
    }
  }
  throw new Error(`gui/plugin.toml: unsupported TOML value for ${key}`)
}

export const validateGuiManifestSource = (
  source: string,
  options?: { readonly expectedVersion?: string },
): Readonly<Record<string, unknown>> => {
  const fields = new Map<string, unknown>()
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*#.*$/, "").trim()
    if (line === "") continue
    const match = TOML_LINE_RE.exec(line)
    if (!match) throw new Error(`gui/plugin.toml: unsupported manifest line: ${line}`)
    const key = match[1]!
    if (!ALLOWED_MANIFEST_KEYS.has(key)) throw new Error(`gui/plugin.toml: unknown field ${key}`)
    if (fields.has(key)) throw new Error(`gui/plugin.toml: duplicate field ${key}`)
    fields.set(key, parseManifestValue(key, match[2]!))
  }
  for (const key of REQUIRED_MANIFEST_KEYS) {
    if (!fields.has(key)) throw new Error(`gui/plugin.toml: missing required field ${key}`)
  }
  const id = fields.get("id")
  if (typeof id !== "string" || !PLUGIN_ID_RE.test(id)) throw new Error("gui/plugin.toml: invalid id")
  const name = fields.get("name")
  if (typeof name !== "string" || name.trim() === "") throw new Error("gui/plugin.toml: invalid name")
  const version = fields.get("version")
  if (typeof version !== "string" || !SEMVER_RE.test(version)) throw new Error("gui/plugin.toml: invalid version")
  if (options?.expectedVersion !== undefined && version !== options.expectedVersion) {
    throw new Error(`gui/plugin.toml: version ${version} does not match package.json version ${options.expectedVersion}`)
  }
  const contract = fields.get("contract")
  if (typeof contract !== "string" || !CONTRACT_RE.test(contract)) throw new Error("gui/plugin.toml: invalid contract")
  const entry = fields.get("entry") ?? "init.js"
  if (typeof entry !== "string" || !ENTRY_RE.test(entry) || entry.includes("..")) throw new Error("gui/plugin.toml: invalid entry")
  const capabilities = fields.get("capabilities") ?? []
  if (!Array.isArray(capabilities) || capabilities.some((item) => typeof item !== "string" || !MANIFEST_CAPABILITIES.has(item))) {
    throw new Error("gui/plugin.toml: invalid capabilities")
  }
  if (!capabilities.includes("server-rpc")) throw new Error("gui/plugin.toml: capabilities must declare server-rpc")
  return Object.fromEntries(fields)
}

const validateGuiPlugin = async (rootDir: string): Promise<void> => {
  const packageJson: unknown = JSON.parse(await readFile(join(rootDir, "package.json"), "utf8"))
  const expectedVersion = isRecord(packageJson) && typeof packageJson.version === "string" ? packageJson.version : undefined
  const manifest = validateGuiManifestSource(await readFile(join(rootDir, "gui", "plugin.toml"), "utf8"), { expectedVersion })
  if (manifest["id"] !== "hmoc-steward-acp" || manifest["contract"] !== "1.22" || manifest["entry"] !== "init.ts") {
    throw new Error("gui/plugin.toml: expected id hmoc-steward-acp, contract 1.22, entry init.ts")
  }
  if (!existsSync(join(rootDir, "gui", String(manifest["entry"])))) {
    throw new Error(`gui/plugin.toml: entry not found at gui/${String(manifest["entry"])}`)
  }
  if (!existsSync(join(rootDir, "node_modules", "@opencode", "plugin", "gui-experimental", "opencode.d.ts"))) {
    throw new Error("gui typecheck declarations missing: @opencode/plugin@2.6.7 gui-experimental declarations are required")
  }
  const check = Bun.spawnSync([process.execPath, "x", "tsgo", "--project", join(rootDir, "gui", "tsconfig.json"), "--noEmit"], {
    cwd: rootDir,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (check.exitCode !== 0) throw new Error(`gui/init.ts typecheck failed (exit ${check.exitCode})`)
}

const validatePackageExports = async (rootDir: string): Promise<void> => {
  const pkgRaw: unknown = JSON.parse(await readFile(join(rootDir, "package.json"), "utf8"))
  if (!isRecord(pkgRaw) || !isRecord(pkgRaw["exports"])) {
    throw new Error("package.json: missing exports object")
  }
  for (const [subpath, target] of Object.entries(pkgRaw["exports"])) {
    if (typeof target !== "string" || target.length === 0) {
      throw new Error(`package.json: invalid exports target for ${subpath}`)
    }
    if (subpath === "./tui") continue
    const rel = target.replace(/^\.\//, "")
    if (!existsSync(join(rootDir, rel))) {
      throw new Error(`package.json: exports[${JSON.stringify(subpath)}] target missing: ${target}`)
    }
  }
  const renderer = join(rootDir, "scripts", "render-harness-descriptors.ts")
  if (existsSync(renderer)) {
    const check = Bun.spawnSync([process.execPath, "--no-env-file", renderer, "--check", "--root", rootDir], {
      cwd: rootDir,
      stdout: "inherit",
      stderr: "inherit",
    })
    if (check.exitCode !== 0) {
      throw new Error(`harness descriptor projection out of sync (exit ${check.exitCode})`)
    }
  }
}

if (import.meta.main) {
  await validatePackageExports(DEFAULT_ROOT)
  await validateGuiPlugin(DEFAULT_ROOT)
  const tuiResult = await Bun.build({
    entrypoints: [join(DEFAULT_ROOT, "tui.tsx")],
    outdir: join(DEFAULT_ROOT, "dist"),
    target: "bun",
    packages: "external",
    plugins: [solid],
  })
  if (!tuiResult.success) throw new AggregateError(tuiResult.logs, "npm TUI build failed")
}
