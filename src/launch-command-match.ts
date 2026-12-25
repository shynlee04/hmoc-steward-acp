import { isWindowsPlatform, pathFor, type FallbackSpec } from "./cross-os-platform"

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const matchesCommandBasename = (basename: string, command: string): boolean =>
  new RegExp(`^${escapeRegExp(command)}(?:\\.(?:exe|cmd|ps1))?$`, "i").test(basename)

export const isPackageRunnerBinary = (binaryPath: string, platform: string): boolean => {
  const base = pathFor(platform).basename(binaryPath).toLowerCase()
  return (
    base === "npx" ||
    base === "npx.cmd" ||
    base === "npx.exe" ||
    base === "npx.ps1" ||
    base === "npx-cli.js" ||
    base === "npx-cli" ||
    base === "bunx" ||
    base === "bunx.cmd" ||
    base === "bunx.exe" ||
    base === "bunx.ps1"
  )
}

const basenameLower = (binaryPath: string): string =>
  (binaryPath.split(/[\\/]/).pop() ?? "").toLowerCase()

const isNpxCommand = (binaryPath: string): boolean => {
  const base = basenameLower(binaryPath)
  return base === "npx" || base === "npx.cmd" || base === "npx.exe" || base === "npx.ps1" || base === "npx-cli.js" || base === "npx-cli"
}

const isBunxCommand = (binaryPath: string): boolean => {
  const base = basenameLower(binaryPath)
  return base === "bunx" || base === "bunx.cmd" || base === "bunx.exe" || base === "bunx.ps1"
}

export const packageRunnerArgv = (
  bin: string,
  pkg: string,
  extra: readonly string[],
  discovered?: string,
): readonly string[] => {
  if (isNpxCommand(bin) || (discovered !== undefined && isNpxCommand(discovered))) {
    return [bin, "-y", pkg, ...extra]
  }
  if (isBunxCommand(bin)) return [bin, pkg, ...extra]
  if (discovered !== undefined && isBunxCommand(discovered)) return [bin, "x", pkg, ...extra]
  return [bin, ...extra]
}

export const stripEnvKeys = (
  envMap: Record<string, string>,
  keys: readonly string[],
  platform: string,
): Record<string, string> => {
  if (keys.length === 0) return envMap
  const next = { ...envMap }
  if (!isWindowsPlatform(platform)) {
    for (const key of keys) delete next[key]
    return next
  }
  const upper = new Set(keys.map((key) => key.toUpperCase()))
  for (const key of Object.keys(next)) {
    if (upper.has(key.toUpperCase())) delete next[key]
  }
  return next
}

export const matchingHomeFallback = (
  homeFallback: readonly FallbackSpec[] | undefined,
  command: string,
): readonly FallbackSpec[] | undefined => {
  if (homeFallback === undefined || homeFallback.length === 0) return undefined
  const filtered = homeFallback.filter((entry) => {
    const leaf = entry.relPath.split(/[\\/]/).pop() ?? ""
    return matchesCommandBasename(leaf, command)
  })
  return filtered.length > 0 ? filtered : undefined
}
