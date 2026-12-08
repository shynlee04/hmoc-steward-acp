import solid from "@opentui/solid/bun-plugin"
import type { BunPlugin } from "bun"
import { readFile } from "node:fs/promises"
import { createRequire, isBuiltin } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url))
const FORBIDDEN_GUI_DIRECT_RE = /^(?:effect|zod)(?:\/|$)/
const OPENCODE_OR_SOLID_RE = /^(?:effect|solid-js|@opencode)(?:\/|$)/

const loadUnknownCjs = (requireFn: NodeRequire, id: string): unknown => requireFn(id)

const readStringArray = (obj: unknown, key: string): string[] => {
  if (typeof obj !== "object" || obj === null) return []
  const val = Reflect.get(obj, key)
  return Array.isArray(val) ? val.filter((item): item is string => typeof item === "string") : []
}

export interface BuildGuiBundleOptions {
  readonly rootDir?: string
  readonly outdir?: string
  readonly naming?: string
}

export const buildGuiBundle = async (options?: BuildGuiBundleOptions): Promise<string> => {
  const rootDir = options?.rootDir ?? DEFAULT_ROOT
  const outdir = options?.outdir ?? join(rootDir, "dist")
  const naming = options?.naming ?? "gui-experimental.cjs"

  const localRequire = createRequire(join(rootDir, "package.json"))
  const babelMod = loadUnknownCjs(localRequire, "@babel/core")
  const transformAsync =
    typeof babelMod === "object" && babelMod !== null ? Reflect.get(babelMod, "transformAsync") : undefined
  if (typeof transformAsync !== "function") {
    throw new Error("@babel/core transformAsync unavailable")
  }
  const presetTypescript = loadUnknownCjs(localRequire, "@babel/preset-typescript")
  const presetSolid = loadUnknownCjs(localRequire, "babel-preset-solid")

  const pluginPkgDir = dirname(Bun.resolveSync("@opencode/plugin/package.json", rootDir))
  const guiModules: unknown = await import(pathToFileURL(join(pluginPkgDir, "dist/gui/modules.js")).href)

  const providedGuiModules = new Set<string>([
    ...readStringArray(guiModules, "pluginSharedModules"),
    ...readStringArray(guiModules, "pluginWindowModules"),
  ])

  const guiBabelPlugin: BunPlugin = {
    name: "opencode-gui-babel",
    setup(build) {
      build.onResolve({ filter: /^[^./\\]/ }, (args) => {
        const source = args.path
        if (source.startsWith("/") || /^[A-Za-z]:[\\/]/.test(source)) return undefined
        if (FORBIDDEN_GUI_DIRECT_RE.test(source)) {
          throw new Error(`Disallowed GUI bundle import "${source}" from ${args.importer}`)
        }
        if (source.startsWith("node:") || isBuiltin(source)) {
          throw new Error(`Disallowed Node builtin import "${source}" in GUI bundle from ${args.importer}`)
        }
        if (providedGuiModules.has(source) || source === "electron") {
          return { path: source, external: true }
        }
        if (OPENCODE_OR_SOLID_RE.test(source)) {
          throw new Error(
            `${source} is not a module the OpenCode app provides to plugin GUIs: ${[...providedGuiModules].join(", ")}`,
          )
        }
        return undefined
      })

      build.onLoad({ filter: /\.(?:tsx|ts)$/ }, async (args) => {
        const source = await readFile(args.path, "utf8")
        const isTsx = args.path.endsWith(".tsx")
        const transformed: unknown = await Reflect.apply(transformAsync, babelMod, [
          source,
          {
            filename: args.path,
            sourceMaps: false,
            presets: [
              [presetTypescript, { isTSX: isTsx, allExtensions: true }],
              ...(isTsx ? [[presetSolid, { moduleName: "solid-js/web", generate: "dom" }]] : []),
            ],
          },
        ])
        const code =
          typeof transformed === "object" && transformed !== null ? Reflect.get(transformed, "code") : undefined
        if (typeof code !== "string") {
          throw new Error(`Babel transform returned empty output for ${args.path}`)
        }
        return { contents: code, loader: "js" }
      })
    },
  }

  const guiResult = await Bun.build({
    entrypoints: [join(rootDir, "src", "gui.tsx")],
    outdir,
    naming,
    format: "cjs",
    splitting: false,
    target: "browser",
    plugins: [guiBabelPlugin],
  })
  if (!guiResult.success) throw new AggregateError(guiResult.logs, "npm GUI build failed")
  return join(outdir, naming)
}

if (import.meta.main) {
  const tuiResult = await Bun.build({
    entrypoints: [join(DEFAULT_ROOT, "tui.tsx")],
    outdir: join(DEFAULT_ROOT, "dist"),
    target: "bun",
    packages: "external",
    plugins: [solid],
  })
  if (!tuiResult.success) throw new AggregateError(tuiResult.logs, "npm TUI build failed")
  await buildGuiBundle({ rootDir: DEFAULT_ROOT, outdir: join(DEFAULT_ROOT, "dist"), naming: "gui-experimental.cjs" })
}
