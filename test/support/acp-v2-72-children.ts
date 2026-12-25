import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface TempCleanupBag {
  readonly dirs: string[]
  readonly cleanup: () => Promise<void>
}

export const createTempCleanupBag = (): TempCleanupBag => {
  const dirs: string[] = []
  return {
    dirs,
    cleanup: async () => {
      while (dirs.length > 0) {
        const dir = dirs.pop()!
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    },
  }
}

export const makeTempDir = async (bag: TempCleanupBag, prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  bag.dirs.push(dir)
  return dir
}

export const writeJsonFile = async (filePath: string, value: unknown): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, JSON.stringify(value), "utf8")
}

export const writeLinesFile = async (filePath: string, lines: readonly unknown[]): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, lines.map((line) => JSON.stringify(line)).join("\n") + (lines.length === 0 ? "" : "\n"), "utf8")
}

export const waitUntil = async (predicate: () => boolean, timeoutMs = 3_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("timed out waiting for expected condition")
}

export const deferred = <T = void>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
