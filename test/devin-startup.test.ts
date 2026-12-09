import { verifiedChildParentage } from "./support/parentage"
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, devinDialect } from "../src/acp"
import { createNativeDelegationDriver } from "../src/opencode/provider-adapter"
import { stampCallNative } from "./support/native-inputs"
import { devinProfile } from "../src/harness-profile"

const SCRATCH = tmpdir()

for (const phase of ["bound", "accepted"] as const) {
test(`ND-22 missing selected executable ends the real driver once, preserving its ${phase} binding without retries or foreign work`, async () => {
  const dir = mkdtempSync(join(SCRATCH, "devin-startup-"))
  const home = join(dir, "home")
  const path = join(dir, "path")
  mkdirSync(home); mkdirSync(path)
  const missing = join(dir, "missing-devin")
  const wire = join(dir, "wire.ndjson")
  const binding = { version: 1, childSessionID: "ses_startup", foreignSessionID: "existing-foreign", turn: phase === "accepted" ? 1 : 0, phase, digest: phase === "accepted" ? "prior-turn-digest" : "", foreignAck: null,
    ...(phase === "accepted" ? { sentText: "previously accepted task" } : {}) }
  const records = new Map<string, unknown>([["bindings/ses_startup", binding]])
  const waits: number[] = []
  const journal: Record<string, unknown>[] = []
  let attempts = 0
  let writes = 0
  const abort = new AbortController()
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile: devinProfile,
    cwd: dir,
    storage: { get: async (key) => records.get(key), set: async (key, value) => { writes++; records.set(key, value) }, remove: async (key) => { records.delete(key) } },
    spawnEngine: async (input) => {
      attempts++
      return Acp.spawn({ argv: [missing, "acp"], cwd: input.cwd, events: input.events, autoApprove: false, dialect: devinDialect, spec: devinProfile.launch,
        env: { PATH: path, HOME: home, DEVIN_BIN: missing, FAKE_ACP_LOG: wire } })
    },
    retryClock: { now: () => 0, wait: async (ms) => {
      waits.push(ms)
      abort.abort(new Error("owned red watchdog: missing executable incorrectly entered retry wait"))
    } },
    bridgeJournal: (entry) => journal.push(entry),
  })
  try {
    const result = await driver.doStream(stampCallNative({
      headers: { "x-opencode-session-id": "ses_startup", "x-steward-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "do not dispatch" }] }], abortSignal: abort.signal,
    }))
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of result.stream) parts.push(part)
    expect(waits).toEqual([])
    expect(attempts).toBe(1)
    const errors = parts.flatMap((part) => part.type === "error" ? [part.error] : [])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ name: "LaunchResolutionError", source: "LOCAL", reason: "missing" })
    expect(errors[0] instanceof Error ? errors[0].message : "").toContain(missing)
    expect(errors[0] instanceof Error ? errors[0].message : "").toContain("DEVIN_BIN")
    expect(errors[0] instanceof Error ? errors[0].cause : undefined).toBeInstanceOf(Error)
    expect(errors[0]).toMatchObject({ data: { command: missing, checkedLocations: [missing] } })
    expect(journal.filter((entry) => entry.event === "retry")).toMatchObject([
      { reason: "terminal LOCAL startup failure", physicalAttempt: 1, baseWaitMs: null, effectiveWaitMs: null,
        provenance: expect.stringContaining("foreign code unreported; kind unreported; message unreported; local failure") },
    ])
    expect(parts.filter((part) => part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end")).toEqual([])
    expect(records.get("bindings/ses_startup")).toBe(binding)
    expect(writes).toBe(0)
    expect(existsSync(wire)).toBe(false)
    expect(parts.filter((part) => part.type === "text-delta")).toEqual([])
  } finally { abort.abort(); await driver.close(); rmSync(dir, { recursive: true, force: true }) }
})
}
