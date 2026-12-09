import { describe, expect, test } from "bun:test"
import type { HarnessEngine } from "../src/engine-port"
import { cwdScopedSessionListBoundary, engineBoundaryHooks } from "../src/session-list-scope"

const engineWithList = (seen: string[]): HarnessEngine => ({
  alive: true,
  newSession: async () => ({ sessionId: "s1" }),
  loadSession: async () => ({}),
  listSessions: async (cwd?: string) => {
    seen.push(cwd ?? "<none>")
    return { sessions: [] }
  },
  prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
  cancel: async () => {},
  setMode: async () => ({}),
  setConfigOption: async () => [],
  close: async () => {},
})

describe("cwd-scoped session/list boundary", () => {
  test("bound lane workspace supplies scope when caller omits cwd", async () => {
    const seen: string[] = []
    const engine = engineWithList(seen)
    const boundary = cwdScopedSessionListBoundary("refused: no scope")
    const bound = boundary(engine, "/lane/workspace")
    await bound.listSessions()
    await bound.listSessions("/caller/workspace")
    await expect(cwdScopedSessionListBoundary("refused: no scope")(engine).listSessions()).rejects.toThrow("refused: no scope")
    expect(seen).toEqual(["/lane/workspace", "/caller/workspace"])
  })

  test("engineBoundaryHooks threads the launch input cwd into the boundary", async () => {
    const seen: string[] = []
    const engine = engineWithList(seen)
    const hooks = engineBoundaryHooks(cwdScopedSessionListBoundary("refused: no scope"), {
      spawnEngine: async () => engine,
      prepareEngine: (input) => ({
        acpBinaryProvenance: { path: "/agy", version: null },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        foreignCoverage: { channels: [], notes: [] },
        spawn: async () => {
          throw new Error("unused in boundary threading test")
        },
      }),
    })
    const spawned = await hooks.spawnEngine({ cwd: "/spawn/cwd", events: {} })
    await spawned.listSessions()
    expect(seen).toEqual(["/spawn/cwd"])
  })
})
