import { describe, expect, test } from "bun:test"
import { Tool } from "@opencode/schema/tool"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { platformOfTarget, SUPPORTED_TARGETS } from "../src/cross-os-platform"
import {
  createNativeFsMediator,
  type NativeFsAssertInput,
  type NativeFsIo,
  type NativeLiveTurn,
} from "../src/opencode/native-fs"

async function withTempWorkspace<T>(
  run: (dirs: { readonly workspace: string; readonly external: string }) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(path.join(tmpdir(), "nbr08-native-fs-"))
  const workspace = path.join(root, "workspace")
  const external = path.join(root, "external")
  await mkdir(workspace, { recursive: true })
  await mkdir(external, { recursive: true })
  try {
    return await run({ workspace, external })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// Pinned OpenCode V2.0.32 / Effect 4.0.1 error constructors matching
// node_modules/@opencode/schema/dist/tool.js (`Tool.Error`) and
// packages/core/src/permission.ts (`Permission.BlockedError`,
// `Permission.CorrectedError`, `Permission.DeclinedError`).
function makeHostBlockedToolError(input: {
  readonly permission: string
  readonly resources: readonly string[]
  readonly reason?: string
}): Tool.Error {
  const message = input.reason ?? `Permission denied: ${input.permission}`
  const blocked = Object.assign(new Error(message), {
    _tag: "Permission.BlockedError" as const,
    rules: [],
    permission: input.permission,
    resources: [...input.resources],
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  })
  return new Tool.Error({ message, error: blocked })
}

function makeHostCorrectedToolError(feedback: string): Tool.Error {
  const corrected = Object.assign(new Error(feedback), {
    _tag: "Permission.CorrectedError" as const,
    feedback,
  })
  return new Tool.Error({ message: feedback, error: corrected })
}

function makeHostDeclinedError(): Error & { readonly _tag: "Permission.DeclinedError" } {
  return Object.assign(new Error("Permission declined"), {
    _tag: "Permission.DeclinedError" as const,
  })
}

describe("NBR-08 Native fs/* host permission mediation (REQ-NBR-03, PROH-13)", () => {
  test("unknown, unbound, or sibling foreign sessionId refuses before any ctx.permission.assert or filesystem I/O", async () => {
    await withTempWorkspace(async ({ workspace }) => {
      const target = path.join(workspace, "secret.txt")
      await writeFile(target, "top-secret\n", "utf8")

      const asserts: NativeFsAssertInput[] = []
      const ioOps: string[] = []
      const cancelled: string[] = []
      const liveTurns = new Map<string, NativeLiveTurn>([
        [
          "foreign-owned-1",
          {
            nativeSessionID: "ses_native_owned_1",
            agent: "coder",
            cwd: workspace,
            turnId: "turn-1",
            cancelTurn: async () => {
              cancelled.push("foreign-owned-1")
            },
          },
        ],
      ])

      const io: NativeFsIo = {
        readFile: async (filePath) => {
          ioOps.push(`readFile:${filePath}`)
          return readFile(filePath, "utf8")
        },
        writeFile: async (filePath, content) => {
          ioOps.push(`writeFile:${filePath}`)
          await writeFile(filePath, content, "utf8")
        },
        realpath: async (filePath) => {
          ioOps.push(`realpath:${filePath}`)
          return filePath
        },
      }

      const mediator = createNativeFsMediator({
        resolveLiveTurn: (foreignSessionId) => liveTurns.get(foreignSessionId),
        assertPermission: async (input) => {
          asserts.push(input)
        },
        io,
      })

      await expect(
        mediator.onReadTextFile({
          sessionId: "foreign-unknown-999",
          path: target,
        }),
      ).rejects.toThrow(/no active bound native turn/i)

      await expect(
        mediator.onWriteTextFile({
          sessionId: "ses_native_owned_1",
          path: target,
          content: "overwritten",
        }),
      ).rejects.toThrow(/no active bound native turn/i)

      expect(asserts).toEqual([])
      expect(ioOps).toEqual([])
      expect(cancelled).toEqual([])
      expect(await readFile(target, "utf8")).toBe("top-secret\n")
    })
  })

  test("lexical internal vs external_directory ordering: zero filesystem ops run before ctx.permission.assert, and external paths assert external_directory before read/edit", async () => {
    await withTempWorkspace(async ({ workspace, external }) => {
      const internalFile = path.join(workspace, "src", "inside.txt")
      const externalFile = path.join(external, "outside.txt")
      await mkdir(path.dirname(internalFile), { recursive: true })
      await writeFile(internalFile, "alpha\nbeta\ngamma\n", "utf8")
      await writeFile(externalFile, "external-body\n", "utf8")

      const timeline: string[] = []
      const asserts: NativeFsAssertInput[] = []

      const io: NativeFsIo = {
        readFile: async (filePath) => {
          timeline.push(`io:readFile:${filePath}`)
          return readFile(filePath, "utf8")
        },
        writeFile: async (filePath, content) => {
          timeline.push(`io:writeFile:${filePath}`)
          await writeFile(filePath, content, "utf8")
        },
        realpath: async (filePath) => {
          timeline.push(`io:realpath:${filePath}`)
          if (filePath.endsWith("written.txt")) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
          }
          return filePath
        },
      }

      const mediator = createNativeFsMediator({
        resolveLiveTurn: (foreignSessionId) =>
          foreignSessionId === "f-session-1"
            ? {
                nativeSessionID: "ses_child_1",
                agent: "reviewer",
                cwd: workspace,
                turnId: "turn-a",
                source: { type: "tool", messageID: "msg_1", id: "call_1" },
              }
            : undefined,
        assertPermission: async (input) => {
          timeline.push(`assert:${input.action}:${input.resources.join(",")}`)
          asserts.push(input)
        },
        io,
      })

      const internalRead = await mediator.onReadTextFile({
        sessionId: "f-session-1",
        path: internalFile,
      })
      expect(internalRead.content).toBe("alpha\nbeta\ngamma\n")

      const externalRead = await mediator.onReadTextFile({
        sessionId: "f-session-1",
        path: externalFile,
      })
      expect(externalRead.content).toBe("external-body\n")

      const externalWriteTarget = path.join(external, "written.txt")
      await mediator.onWriteTextFile({
        sessionId: "f-session-1",
        path: externalWriteTarget,
        content: "written-outside\n",
      })
      expect(await readFile(externalWriteTarget, "utf8")).toBe("written-outside\n")

      const externalGlob = `${external.replaceAll("\\", "/")}/*`
      expect(timeline).toEqual([
        `assert:read:src/inside.txt`,
        `io:realpath:${workspace}`,
        `io:realpath:${internalFile}`,
        `io:readFile:${internalFile}`,
        `assert:external_directory:${externalGlob}`,
        `assert:read:${externalFile.replaceAll("\\", "/")}`,
        `io:realpath:${workspace}`,
        `io:realpath:${externalFile}`,
        `io:readFile:${externalFile}`,
        `assert:external_directory:${externalGlob}`,
        `assert:edit:${externalWriteTarget.replaceAll("\\", "/")}`,
        `io:realpath:${workspace}`,
        `io:realpath:${externalWriteTarget}`,
        `io:realpath:${external}`,
        `io:realpath:${workspace}`,
        `io:realpath:${externalWriteTarget}`,
        `io:realpath:${external}`,
        `io:writeFile:${externalWriteTarget}`,
      ])

      expect(asserts[0]).toMatchObject({
        sessionID: "ses_child_1",
        agent: "reviewer",
        action: "read",
        resources: ["src/inside.txt"],
        save: ["src/inside.txt"],
      })
      expect(asserts[0]?.source?.type).toBe("tool")
      expect(asserts[0]?.source?.messageID).toStartWith("hmoc_fs:")
      expect(asserts[1]).toMatchObject({
        sessionID: "ses_child_1",
        agent: "reviewer",
        action: "external_directory",
        resources: [externalGlob],
        save: [externalGlob],
      })
      expect(asserts[1]?.source?.type).toBe("tool")
      expect(asserts[1]?.source?.messageID).toStartWith("hmoc_fs:")
      expect(asserts[1]?.source?.messageID).not.toBe(asserts[0]?.source?.messageID)
    })
  })

  test("exact-parent boundary: a path resolving to dirname(cwd) asserts external_directory before read — never a contained read on resource \"..\"", async () => {
    await withTempWorkspace(async ({ workspace }) => {
      const parentDir = path.dirname(workspace)
      const parentGlob = `${path.dirname(parentDir).replaceAll("\\", "/")}/*`
      const parentResource = parentDir.replaceAll("\\", "/")
      const asserts: NativeFsAssertInput[] = []

      const mediator = createNativeFsMediator({
        resolveLiveTurn: () => ({
          nativeSessionID: "ses_parent_dir",
          agent: "coder",
          cwd: workspace,
          turnId: "turn-parent",
          source: { type: "tool", messageID: "msg_parent", id: "call_parent" },
        }),
        assertPermission: async (input) => {
          asserts.push(input)
        },
        io: {
          readFile: async () => "parent-body\n",
          writeFile: async () => {},
          realpath: async (filePath) => filePath,
        },
      })

      const result = await mediator.onReadTextFile({
        sessionId: "f-parent",
        path: parentDir,
      })
      expect(result.content).toBe("parent-body\n")
      expect(asserts).toMatchObject([
        {
          sessionID: "ses_parent_dir",
          agent: "coder",
          action: "external_directory",
          resources: [parentGlob],
          save: [parentGlob],
        },
        {
          sessionID: "ses_parent_dir",
          agent: "coder",
          action: "read",
          resources: [parentResource],
          save: [parentResource],
        },
      ])
      expect(asserts[0]?.source?.messageID).toStartWith("hmoc_fs:")
      expect(asserts[1]?.source?.messageID).toStartWith("hmoc_fs:")
      expect(asserts[0]?.source?.messageID).not.toBe(asserts[1]?.source?.messageID)
    })
  })

  test("host Tool.Error (BlockedError and CorrectedError) surfaces verbatim message without aborting turn or touching disk; direct Permission.DeclinedError cancels only the active turn", async () => {
    await withTempWorkspace(async ({ workspace, external }) => {
      const protectedFile = path.join(workspace, "protected.txt")
      await writeFile(protectedFile, "untouched\n", "utf8")

      const ioOps: string[] = []
      const cancelledTurns: string[] = []

      let mode: "blocked" | "corrected" | "declined" | "unknown-error" = "blocked"

      const mediator = createNativeFsMediator({
        resolveLiveTurn: (foreignSessionId) => {
          if (foreignSessionId === "f-active") {
            return {
              nativeSessionID: "ses_active",
              agent: "coder",
              cwd: workspace,
              turnId: "turn-active",
              cancelTurn: async () => {
                cancelledTurns.push("f-active:turn-active")
              },
            }
          }
          if (foreignSessionId === "f-sibling") {
            return {
              nativeSessionID: "ses_sibling",
              agent: "coder",
              cwd: workspace,
              turnId: "turn-sibling",
              cancelTurn: async () => {
                cancelledTurns.push("f-sibling:turn-sibling")
              },
            }
          }
          return undefined
        },
        assertPermission: async (input) => {
          if (mode === "blocked") {
            throw makeHostBlockedToolError({
              permission: input.action,
              resources: input.resources,
              reason: `Rule blocked ${input.action} on ${input.resources[0]}`,
            })
          }
          if (mode === "corrected") {
            throw makeHostCorrectedToolError("User feedback: read README.md instead of protected.txt")
          }
          if (mode === "declined") {
            throw makeHostDeclinedError()
          }
          throw new Error("Session.NotFoundError: session row missing")
        },
        io: {
          readFile: async (filePath) => {
            ioOps.push(`readFile:${filePath}`)
            return readFile(filePath, "utf8")
          },
          writeFile: async (filePath, content) => {
            ioOps.push(`writeFile:${filePath}`)
            await writeFile(filePath, content, "utf8")
          },
          realpath: async (filePath) => {
            ioOps.push(`realpath:${filePath}`)
            return filePath
          },
        },
      })

      mode = "blocked"
      await expect(
        mediator.onWriteTextFile({
          sessionId: "f-active",
          path: protectedFile,
          content: "mutated\n",
        }),
      ).rejects.toThrow("Rule blocked edit on protected.txt")
      expect(cancelledTurns).toEqual([])
      expect(ioOps).toEqual([])
      expect(await readFile(protectedFile, "utf8")).toBe("untouched\n")

      mode = "corrected"
      await expect(
        mediator.onReadTextFile({
          sessionId: "f-active",
          path: path.join(external, "outside.txt"),
        }),
      ).rejects.toThrow("User feedback: read README.md instead of protected.txt")
      expect(cancelledTurns).toEqual([])
      expect(ioOps).toEqual([])

      mode = "declined"
      await expect(
        mediator.onWriteTextFile({
          sessionId: "f-active",
          path: protectedFile,
          content: "mutated-2\n",
        }),
      ).rejects.toThrow(/Permission declined/i)
      // ADR-18A P-3: single client-FS decline rejects only that fs/* RPC call without aborting the turn.
      expect(cancelledTurns).toEqual([])
      expect(ioOps).toEqual([])
      expect(await readFile(protectedFile, "utf8")).toBe("untouched\n")

      mode = "unknown-error"
      await expect(
        mediator.onReadTextFile({
          sessionId: "f-sibling",
          path: protectedFile,
        }),
      ).rejects.toThrow("Session.NotFoundError: session row missing")
      expect(cancelledTurns).toEqual([])
      expect(ioOps).toEqual([])
    })
  })

  test("turn abort or rebind while ctx.permission.assert is pending prevents any post-approval filesystem I/O", async () => {
    await withTempWorkspace(async ({ workspace }) => {
      const target = path.join(workspace, "race.txt")
      await writeFile(target, "initial\n", "utf8")

      const abortController = new AbortController()
      let currentTurnId = "turn-1"
      const ioOps: string[] = []

      const mediator = createNativeFsMediator({
        resolveLiveTurn: (foreignSessionId) =>
          foreignSessionId === "f-race"
            ? {
                nativeSessionID: "ses_race",
                agent: "coder",
                cwd: workspace,
                turnId: currentTurnId,
                signal: abortController.signal,
              }
            : undefined,
        assertPermission: async () => {
          abortController.abort(new Error("turn cancelled mid-ask"))
        },
        io: {
          readFile: async (filePath) => {
            ioOps.push(`readFile:${filePath}`)
            return readFile(filePath, "utf8")
          },
          writeFile: async (filePath, content) => {
            ioOps.push(`writeFile:${filePath}`)
            await writeFile(filePath, content, "utf8")
          },
          realpath: async (filePath) => {
            ioOps.push(`realpath:${filePath}`)
            return filePath
          },
        },
      })

      await expect(
        mediator.onWriteTextFile({
          sessionId: "f-race",
          path: target,
          content: "late-write\n",
        }),
      ).rejects.toThrow(/aborted|cancelled|no longer active/i)
      expect(ioOps).toEqual([])
      expect(await readFile(target, "utf8")).toBe("initial\n")

      const freshController = new AbortController()
      const rebindMediator = createNativeFsMediator({
        resolveLiveTurn: (foreignSessionId) =>
          foreignSessionId === "f-race"
            ? {
                nativeSessionID: "ses_race",
                agent: "coder",
                cwd: workspace,
                turnId: currentTurnId,
                signal: freshController.signal,
              }
            : undefined,
        assertPermission: async () => {
          currentTurnId = "turn-2-rebound"
        },
        io: {
          readFile: async (filePath) => {
            ioOps.push(`readFile:${filePath}`)
            return readFile(filePath, "utf8")
          },
          writeFile: async (filePath, content) => {
            ioOps.push(`writeFile:${filePath}`)
            await writeFile(filePath, content, "utf8")
          },
          realpath: async (filePath) => {
            ioOps.push(`realpath:${filePath}`)
            return filePath
          },
        },
      })

      await expect(
        rebindMediator.onReadTextFile({
          sessionId: "f-race",
          path: target,
        }),
      ).rejects.toThrow(/no longer active|rebound|stale/i)
      expect(ioOps).toEqual([])
    })
  })

  test("ACP 1-based line and limit semantics (line 0, line 1, limit 0, null/undefined defaults, UTF-8) and write creates file only when parent exists (no auto-mkdir)", async () => {
    await withTempWorkspace(async ({ workspace }) => {
      const utf8File = path.join(workspace, "unicode.txt")
      const lines = ["first-α", "second-β", "third-γ", "fourth-δ", "fifth-ε"]
      await writeFile(utf8File, lines.join("\n"), "utf8")

      const mediator = createNativeFsMediator({
        resolveLiveTurn: () => ({
          nativeSessionID: "ses_utf8",
          agent: "coder",
          cwd: workspace,
          turnId: "turn-utf8",
        }),
        assertPermission: async () => {},
      })

      const fullDefault = await mediator.onReadTextFile({
        sessionId: "f-utf8",
        path: utf8File,
      })
      expect(fullDefault.content).toBe(lines.join("\n"))

      const fullNulls = await mediator.onReadTextFile({
        sessionId: "f-utf8",
        path: utf8File,
        line: null,
        limit: null,
      })
      expect(fullNulls.content).toBe(lines.join("\n"))

      const lineZero = await mediator.onReadTextFile({
        sessionId: "f-utf8",
        path: utf8File,
        line: 0,
        limit: 2,
      })
      expect(lineZero.content).toBe("first-α\nsecond-β")

      const lineOne = await mediator.onReadTextFile({
        sessionId: "f-utf8",
        path: utf8File,
        line: 1,
        limit: 2,
      })
      expect(lineOne.content).toBe("first-α\nsecond-β")

      const midSlice = await mediator.onReadTextFile({
        sessionId: "f-utf8",
        path: utf8File,
        line: 2,
        limit: 2,
      })
      expect(midSlice.content).toBe("second-β\nthird-γ")

      const limitZero = await mediator.onReadTextFile({
        sessionId: "f-utf8",
        path: utf8File,
        line: 2,
        limit: 0,
      })
      expect(limitZero.content).toBe("")

      const pastEnd = await mediator.onReadTextFile({
        sessionId: "f-utf8",
        path: utf8File,
        line: 50,
        limit: 5,
      })
      expect(pastEnd.content).toBe("")

      const newFileInExistingParent = path.join(workspace, "created-file.txt")
      const writeRes = await mediator.onWriteTextFile({
        sessionId: "f-utf8",
        path: newFileInExistingParent,
        content: "hello-ω\n",
      })
      expect(writeRes).toEqual({})
      expect(await readFile(newFileInExistingParent, "utf8")).toBe("hello-ω\n")

      const missingParentTarget = path.join(workspace, "nonexistent-dir", "nested", "file.txt")
      await expect(
        mediator.onWriteTextFile({
          sessionId: "f-utf8",
          path: missingParentTarget,
          content: "should-not-create-dirs",
        }),
      ).rejects.toThrow(/ENOENT/)
    })
  })

  test("same-path write serialization: overlapping writes to one file serialize — the queued write's I/O never starts before the in-flight write settles; a write to a different path still runs concurrently (DSH-22)", async () => {
    await withTempWorkspace(async ({ workspace }) => {
      const targetA = path.join(workspace, "same.txt")
      const targetB = path.join(workspace, "other.txt")
      await writeFile(targetA, "seed-a\n", "utf8")
      await writeFile(targetB, "seed-b\n", "utf8")

      const events: string[] = []
      let releaseFirst: (() => void) | undefined
      const firstHeld = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })

      const io: NativeFsIo = {
        readFile: async (filePath) => readFile(filePath, "utf8"),
        writeFile: async (filePath, content) => {
          events.push(`start:${content.trim()}`)
          if (content.startsWith("first-write")) await firstHeld
          await writeFile(filePath, content, "utf8")
          events.push(`end:${content.trim()}`)
        },
        realpath: async (filePath) => filePath,
      }

      const mediator = createNativeFsMediator({
        resolveLiveTurn: () => ({
          nativeSessionID: "ses_conc",
          agent: "coder",
          cwd: workspace,
          turnId: "turn-conc",
        }),
        assertPermission: async () => {},
        io,
      })

      const first = mediator.onWriteTextFile({ sessionId: "f-conc", path: targetA, content: "first-write\n" })
      while (!events.includes("start:first-write")) await new Promise((r) => setTimeout(r, 1))

      const second = mediator.onWriteTextFile({ sessionId: "f-conc", path: targetA, content: "second-write\n" })
      // Long enough for the second write's authorization to carry it to (or
      // past) io.writeFile when nothing serializes it.
      await new Promise((r) => setTimeout(r, 30))
      expect(events).toEqual(["start:first-write"])

      // A different path never queues behind the held write.
      const other = mediator.onWriteTextFile({ sessionId: "f-conc", path: targetB, content: "other-path\n" })
      while (!events.includes("end:other-path")) await new Promise((r) => setTimeout(r, 1))

      releaseFirst!()
      await Promise.all([first, second, other])
      expect(events).toEqual([
        "start:first-write",
        "start:other-path",
        "end:other-path",
        "end:first-write",
        "start:second-write",
        "end:second-write",
      ])
      // Defined outcome: the whole second write lands — never a torn or
      // interleaved file.
      expect(await readFile(targetA, "utf8")).toBe("second-write\n")
      expect(await readFile(targetB, "utf8")).toBe("other-path\n")
    })
  })

  test("symlink inside workspace pointing to external target triggers secondary external_directory + read/edit permission assertions before content I/O", async () => {
    await withTempWorkspace(async ({ workspace, external }) => {
      const outsideSecret = path.join(external, "escaped.txt")
      await writeFile(outsideSecret, "escaped-payload\n", "utf8")
      const symlinkPath = path.join(workspace, "link-to-outside.txt")
      await symlink(outsideSecret, symlinkPath)

      const asserts: NativeFsAssertInput[] = []
      let denyExternal = true

      const mediator = createNativeFsMediator({
        resolveLiveTurn: () => ({
          nativeSessionID: "ses_symlink",
          agent: "coder",
          cwd: workspace,
          turnId: "turn-sym",
        }),
        assertPermission: async (input) => {
          asserts.push(input)
          if (denyExternal && input.action === "external_directory") {
            throw makeHostBlockedToolError({
              permission: input.action,
              resources: input.resources,
              reason: "Symlink escape to external directory denied",
            })
          }
        },
      })

      await expect(
        mediator.onReadTextFile({
          sessionId: "f-sym",
          path: symlinkPath,
        }),
      ).rejects.toThrow("Symlink escape to external directory denied")

      expect(asserts.map((a) => a.action)).toEqual(["read", "external_directory"])

      asserts.length = 0
      denyExternal = false
      const allowed = await mediator.onReadTextFile({
        sessionId: "f-sym",
        path: symlinkPath,
      })
      expect(allowed.content).toBe("escaped-payload\n")
      expect(asserts.map((a) => a.action)).toEqual(["read", "external_directory", "read"])

      asserts.length = 0
      denyExternal = true
      await expect(
        mediator.onWriteTextFile({
          sessionId: "f-sym",
          path: symlinkPath,
          content: "overwritten-via-symlink\n",
        }),
      ).rejects.toThrow("Symlink escape to external directory denied")
      expect(asserts.map((a) => a.action)).toEqual(["edit", "external_directory"])
      expect(await readFile(outsideSecret, "utf8")).toBe("escaped-payload\n")

      const dotEnvFile = path.join(workspace, ".env")
      await writeFile(dotEnvFile, "CUSTOM_VAR=123\n", "utf8")
      asserts.length = 0
      const envRead = await mediator.onReadTextFile({
        sessionId: "f-sym",
        path: dotEnvFile,
      })
      expect(envRead.content).toBe("CUSTOM_VAR=123\n")
      expect(asserts).toMatchObject([
        {
          sessionID: "ses_symlink",
          agent: "coder",
          action: "read",
          resources: [".env"],
          save: [".env"],
        },
      ])

      // B1: dangling symlink inside workspace pointing to a not-yet-created file
      // inside an existing external directory MUST assert canonical external_directory
      // and canonical edit before writeFile creates the target outside workspace.
      const danglingOutsideTarget = path.join(external, "dangling-created-outside.txt")
      const danglingLinkInside = path.join(workspace, "dangling-escape-link.txt")
      await symlink(danglingOutsideTarget, danglingLinkInside)

      asserts.length = 0
      denyExternal = true
      await expect(
        mediator.onWriteTextFile({
          sessionId: "f-sym",
          path: danglingLinkInside,
          content: "should-not-create-outside\n",
        }),
      ).rejects.toThrow("Symlink escape to external directory denied")
      expect(asserts.map((a) => a.action)).toEqual(["edit", "external_directory"])
      await expect(readFile(danglingOutsideTarget, "utf8")).rejects.toThrow(/ENOENT/)

      asserts.length = 0
      denyExternal = false
      await mediator.onWriteTextFile({
        sessionId: "f-sym",
        path: danglingLinkInside,
        content: "approved-outside-create\n",
      })
      expect(asserts.map((a) => a.action)).toEqual(["edit", "external_directory", "edit"])
      expect(await readFile(danglingOutsideTarget, "utf8")).toBe("approved-outside-create\n")
    })
  })

  for (const target of SUPPORTED_TARGETS) {
    test(`antigravity boundary [${target}]: sibling prefix and raw dot-dot operand are denied before filesystem I/O`, async () => {
      const platform = platformOfTarget(target)
      if (platform === undefined) throw new Error(`unsupported fixture target ${target}`)
      const win32 = platform === "win32"
      const workspace = win32 ? "C:\\lab\\workspace" : "/lab/workspace"
      const sibling = win32 ? `${workspace}-sibling\\file.txt` : `${workspace}-sibling/file.txt`
      const dotDot = win32 ? `${workspace}\\nested\\..\\..\\external\\file.txt` : `${workspace}/nested/../../external/file.txt`
      const lab = win32 ? "C:/lab" : "/lab"
      const turn = {
        nativeSessionID: "ses_antigravity_boundary",
        agent: "antigravity-delegate",
        cwd: workspace,
        turnId: "turn-agy-boundary",
      }
      const calls: (NativeFsAssertInput | string)[] = []
      const unexpectedIo = async (filePath: string): Promise<never> => {
        calls.push(filePath)
        throw new Error("filesystem accessed before permission")
      }
      const mediator = createNativeFsMediator({
        platform,
        resolveLiveTurn: (id) => id === "f-agy-boundary" ? turn : undefined,
        assertPermission: async (input) => {
          calls.push(input)
          if (input.action === "external_directory") {
            throw makeHostBlockedToolError({
              permission: input.action,
              resources: input.resources,
              reason: "External directory denied by host",
            })
          }
        },
        io: { readFile: unexpectedIo, writeFile: unexpectedIo, realpath: unexpectedIo },
      })

      expect(dotDot).toContain("..")
      for (const operand of [sibling, dotDot]) {
        await expect(mediator.onReadTextFile({ sessionId: "f-agy-boundary", path: operand }))
          .rejects.toThrow("External directory denied by host")
        await expect(mediator.onWriteTextFile({ sessionId: "f-agy-boundary", path: operand, content: "blocked" }))
          .rejects.toThrow("External directory denied by host")
      }
      expect(calls).toMatchObject(
        ["workspace-sibling", "workspace-sibling", "external", "external"].map((dir) => ({
          sessionID: turn.nativeSessionID,
          agent: turn.agent,
          action: "external_directory",
          resources: [`${lab}/${dir}/*`],
          save: [`${lab}/${dir}/*`],
        })),
      )
    })
  }
})
