import { expect, test } from "bun:test"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../src/engine-launch"
import { canonicalSessionOpenerFor } from "../src/harnesses/registry"
import { fakeEngineSpawn, FAKE_BIN } from "./support/engine"

test("opening a Devin Harness session uses the caller's preparation and the serving engine's lifetime and capabilities", async () => {
  const cwd = import.meta.dir
  const events = {}
  const preparations: EngineLaunchInput[] = []
  let spawnCount = 0
  const provenance = { path: FAKE_BIN, version: null }
  const clientCapabilities = { fs: { readTextFile: false, writeTextFile: false } }
  const prepare = (input: EngineLaunchInput): PreparedEngineLaunch => {
    preparations.push(input)
    return {
      acpBinaryProvenance: provenance,
      clientCapabilities,
      foreignCoverage: { channels: [], notes: [] },
      spawn: () => {
        spawnCount++
        return fakeEngineSpawn()(input)
      },
    }
  }

  const prepared = prepare({ cwd, events })
  const openDevin = canonicalSessionOpenerFor("devin", prepare)
  if (openDevin === undefined) throw new Error("missing devin session opener")
  const session = await openDevin({ cwd, events }, prepared)
  try {
    expect(preparations).toEqual([{ cwd, events }])
    expect(spawnCount).toBe(1)
    expect(session.alive).toBe(true)
    expect(session.provenance).toMatchObject(provenance)
    expect(session.capabilities).toMatchObject({ clientCapabilities, initialized: { protocolVersion: 1 } })
    await expect(session.client.newSession({ cwd })).resolves.toMatchObject({ sessionId: expect.any(String) })
  } finally {
    await Promise.all([session.close(), session.client.close()])
  }
  expect(session.alive).toBe(false)
  await expect(session.client.newSession({ cwd })).rejects.toThrow()
})
