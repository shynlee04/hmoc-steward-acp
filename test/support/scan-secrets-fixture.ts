import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import ts from "typescript"

export const SCAN_SECRETS_ENTRY = "scripts/scan-secrets.ts"

const LOCAL_EXTENSIONS = ["", ".ts", ".mts", ".cts", ".mjs", ".js", ".cjs"] as const

function toPosixRelative(rootDir: string, absPath: string): string {
  const rel = relative(rootDir, absPath)
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) {
    throw new Error(`scan-secrets closure path escaped root ${rootDir}: ${absPath}`)
  }
  return rel.split(sep).join("/")
}

function resolveLocalImport(rootDir: string, fromFile: string, specifier: string): string {
  const base = resolve(dirname(fromFile), specifier)
  for (const ext of LOCAL_EXTENSIONS) {
    const candidate = ext === "" ? base : `${base}${ext}`
    if (existsSync(candidate)) {
      return toPosixRelative(rootDir, candidate)
    }
  }
  throw new Error(`Unable to resolve relative import ${JSON.stringify(specifier)} from ${fromFile}`)
}

export function resolveScanSecretsClosure(rootDir: string): readonly string[] {
  const visited = new Set<string>()
  const queue: string[] = [SCAN_SECRETS_ENTRY]

  while (queue.length > 0) {
    const relPath = queue.shift()
    if (relPath === undefined || visited.has(relPath)) continue
    const absPath = join(rootDir, relPath)
    if (!existsSync(absPath)) {
      throw new Error(`Missing scan-secrets closure file: ${absPath}`)
    }
    visited.add(relPath)

    const source = readFileSync(absPath, "utf8")
    const info = ts.preProcessFile(source, true, true)
    for (const imported of info.importedFiles) {
      if (!imported.fileName.startsWith(".")) continue
      const depRel = resolveLocalImport(rootDir, absPath, imported.fileName)
      if (!visited.has(depRel)) {
        queue.push(depRel)
      }
    }
  }

  return [...visited].sort()
}

export function copyScanSecretsFixture(rootDir: string, targetRepoDir: string): readonly string[] {
  const files = resolveScanSecretsClosure(rootDir)
  for (const relPath of files) {
    const src = join(rootDir, relPath)
    const dst = join(targetRepoDir, relPath)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst)
  }
  return files
}
