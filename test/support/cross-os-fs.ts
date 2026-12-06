// Shared injected-filesystem fixture for cross-OS target coverage: a
// literal-path file table implementing the seam's PlatformIo surface, so
// win32-target lookups and probes run deterministically on the test host
// without pretending the Darwin disk is a Windows machine.
import type { PlatformIo, StatLike } from "../../src/cross-os-platform"

export type FakeFile =
  | { readonly kind: "file"; readonly bytes: Uint8Array; readonly mode: number }
  | { readonly kind: "directory" }
  | { readonly kind: "fifo" | "socket" | "device" }
  | { readonly kind: "symlink"; readonly target: string }
  | { readonly kind: "broken-symlink"; readonly target: string }
  | { readonly kind: "symlink-loop" }

const enoent = (): Error & { code: string } => Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })

export const fakeIo = (files: Record<string, FakeFile>): PlatformIo => {
  const lstatOne = (p: string): StatLike => {
    const f = files[p]
    if (f === undefined) throw enoent()
    if (f.kind === "symlink-loop") throw Object.assign(new Error("ELOOP: symlink loop"), { code: "ELOOP" })
    const file = f.kind === "file"
    return {
      isFile: () => file,
      isDirectory: () => f.kind === "directory",
      isSymbolicLink: () => f.kind === "symlink" || f.kind === "broken-symlink",
      isFIFO: () => f.kind === "fifo",
      isSocket: () => f.kind === "socket",
      isBlockDevice: () => f.kind === "device",
      isCharacterDevice: () => f.kind === "device",
      mode: file ? f.mode : 0,
    }
  }
  const statOne = (p: string): StatLike => {
    const f = files[p]
    if (f === undefined) throw enoent()
    if (f.kind === "symlink-loop") throw Object.assign(new Error("ELOOP: symlink loop"), { code: "ELOOP" })
    if (f.kind === "broken-symlink") throw enoent()
    if (f.kind === "symlink") return statOne(f.target)
    return lstatOne(p)
  }
  return {
    lstat: lstatOne,
    stat: statOne,
    access: (p, mode) => {
      const s = statOne(p)
      if ((mode & 1) !== 0 && (s.mode & 0o111) === 0) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
      }
    },
    readHead: (p, n) => {
      let f = files[p]
      if (f === undefined) throw enoent()
      if (f.kind === "symlink-loop") throw Object.assign(new Error("ELOOP: symlink loop"), { code: "ELOOP" })
      if (f.kind === "broken-symlink") throw enoent()
      while (f !== undefined && f.kind === "symlink") f = files[f.target]
      if (f === undefined || f.kind !== "file") throw enoent()
      return f.bytes.slice(0, n)
    },
    realpath: (p) => {
      const f = files[p]
      if (f === undefined) throw enoent()
      if (f.kind === "symlink-loop") throw Object.assign(new Error("ELOOP: symlink loop"), { code: "ELOOP" })
      if (f.kind === "broken-symlink") throw enoent()
      if (f.kind === "symlink") return fakeIo(files).realpath!(f.target)
      return p
    },
  }
}

export const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
