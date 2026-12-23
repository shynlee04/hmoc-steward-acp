// MH-79 (REQ-HM-06) — the bounded pre-turn discovery runner. Injected fake
// engines prove the closed outcomes, teardown, suppression and the zero
// prompt/auth/mode/binding effects without spawning a vendor binary.
import { describe, expect, test } from "bun:test"
import { catalogEvidenceKey, parseCatalogEvidence, projectCatalogToProviderModels } from "../src/acp-session-core"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  buildScopedCatalogEvidence,
  catalogDiscoveryKey,
  parseCatalogDiscoveryReceipt,
  runCatalogDiscovery,
  SESSION_PROBE_DISCLOSURES,
} from "../src/core/discovery"
import type {
  CatalogDiscoveryCandidate,
  CatalogDiscoveryEngine,
  CatalogDiscoveryStorage,
} from "../src/core/discovery"
import type { NewSessionResult } from "../src/acp"

const T0 = new Date("2026-11-28T10:00:00.000Z")
const BINARY = { path: "/fake/acp", version: "1.0.0" }

const memoryStorage = (initial: Readonly<Record<string, unknown>> = {}) => {
  const map = new Map<string, unknown>(Object.entries(initial))
  const storage: CatalogDiscoveryStorage = {
    get: async (key) => map.get(key),
    set: async (key, value) => void map.set(key, value),
  }
  return { map, storage }
}

const catalogSession = (sessionId = "foreign-1"): NewSessionResult => ({
  sessionId,
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "model-a",
      options: [{ value: "model-a", name: "A" }, { value: "model-b", name: "B" }],
    },
    {
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
    },
  ],
})

interface FakeEngine extends CatalogDiscoveryEngine {
  readonly calls: string[]
  readonly newSessionCalls: Array<readonly unknown[]>
}

const fakeEngine = (input: {
  readonly session?: () => Promise<NewSessionResult>
  readonly closeSession?: (sessionId: string) => Promise<boolean>
  readonly close?: () => Promise<void>
} = {}): FakeEngine => {
  const calls: string[] = []
  const newSessionCalls: Array<readonly unknown[]> = []
  return {
    calls,
    newSessionCalls,
    newSession: async (cwd, mcpServers) => {
      calls.push("session/new")
      newSessionCalls.push([cwd, mcpServers])
      return input.session === undefined ? catalogSession() : input.session()
    },
    ...(input.closeSession === undefined
      ? { closeSessionIfAdvertised: async () => true }
      : { closeSessionIfAdvertised: input.closeSession }),
    close: async () => {
      calls.push("close")
      if (input.close !== undefined) await input.close()
    },
  }
}

const candidate = (input: {
  readonly engine?: FakeEngine
  readonly prepare?: () => { spawn: () => Promise<CatalogDiscoveryEngine> }
  readonly timeoutMs?: number
  readonly authEpoch?: number
  readonly skip?: "signed-out"
  readonly cwd?: string
  readonly acpBinary?: CatalogDiscoveryCandidate["acpBinary"]
} = {}): CatalogDiscoveryCandidate => ({
  harness: "devin",
  profile: { effortOptionIds: ["thought_level"] },
  acpBinary: input.acpBinary === undefined ? BINARY : input.acpBinary,
  authEpoch: input.authEpoch ?? 0,
  cwd: input.cwd ?? "/workspace",
  ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  ...(input.skip === undefined ? {} : { skip: input.skip }),
  ...(input.prepare === undefined
    ? { prepare: () => ({ spawn: async () => input.engine ?? fakeEngine() }) }
    : { prepare: input.prepare }),
})

const runOne = async (
  candidateInput: CatalogDiscoveryCandidate,
  storage: CatalogDiscoveryStorage,
  options: { readonly signal?: AbortSignal; readonly journal?: (subject: string, detail: string) => void } = {},
) => {
  const results = await runCatalogDiscovery({
    candidates: [candidateInput],
    storage,
    now: () => T0,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.journal === undefined ? {} : { journal: options.journal }),
  })
  expect(results).toHaveLength(1)
  return results[0]!
}

describe("catalog discovery runner — closed outcomes", () => {
  test("observed: writes scoped evidence from the real carrier, closes the advertised session and always closes the process", async () => {
    const engine = fakeEngine()
    const { map, storage } = memoryStorage()
    const result = await runOne(candidate({ engine }), storage)

    expect(engine.newSessionCalls).toEqual([["/workspace", []]])
    expect(engine.calls).toEqual(["session/new", "close"])
    expect(result.receipt).toMatchObject({
      harness: "devin",
      outcome: "observed",
      source: "session/new",
      teardown: "session-closed+process-closed",
      acpBinary: BINARY,
      authEpoch: 0,
      cwd: "/workspace",
      observedAt: T0.toISOString(),
    })
    expect(result.receipt?.disclosure.length).toBeGreaterThan(0)
    expect(parseCatalogEvidence(map.get(catalogEvidenceKey("devin")))).toMatchObject({
      harness: "devin",
      models: ["model-a", "model-b"],
      currentModel: "model-a",
      thinking: ["low", "high"],
      acpBinary: BINARY,
      authEpoch: 0,
      cwd: "/workspace",
    })
    expect([...map.keys()].sort()).toEqual(["catalog-discovery/devin", "catalog-evidence/devin"])
  })

  test("disclosure names foreign network/auth and credential validation, vendor MCP initialization and durable retained records; zero-effect claims stay exact", async () => {
    const { storage } = memoryStorage()
    const result = await runOne(candidate(), storage)
    const disclosure = (result.receipt?.disclosure ?? []).join("\n")
    const lower = disclosure.toLowerCase()

    for (const topic of ["network", "auth", "credential", "mcp", "durable", "retain"]) {
      expect(lower, `disclosure covers ${topic}`).toContain(topic)
    }
    expect(disclosure).toContain("zero session/prompt frames")
    expect(disclosure).toContain("never calls authenticate")
    expect(disclosure).toContain("forwards no MCP server entries")
    expect(lower).not.toContain("aborted setup")
  })

  test("doctor disclosure names the same network, credential, MCP and durable-record effects", () => {
    const disclosure = [
      SESSION_PROBE_DISCLOSURES.durableForeignSession,
      ...SESSION_PROBE_DISCLOSURES.sideEffects,
    ].join("\n")
    const lower = disclosure.toLowerCase()

    expect(disclosure).toContain("durable foreign session")
    for (const topic of ["network", "auth", "credential", "mcp", "retain"]) {
      expect(lower, `doctor disclosure covers ${topic}`).toContain(topic)
    }
  })

  test("launch-unresolved: a throwing prepare writes an honest artifact-less receipt and spawns nothing", async () => {
    const { map, storage } = memoryStorage()
    const result = await runOne(
      {
        harness: "antigravity",
        profile: { effortOptionIds: ["thought_level"] },
        acpBinary: null,
        authEpoch: 2,
        cwd: "/workspace",
        prepare: () => {
          throw new Error("antigravity: no launch command")
        },
      },
      storage,
    )
    expect(result.receipt).toMatchObject({
      harness: "antigravity",
      outcome: "launch-unresolved",
      authEpoch: 2,
      cwd: "/workspace",
    })
    expect(result.receipt?.acpBinary).toBeUndefined()
    expect(result.receipt?.detail).toContain("no launch command")
    expect([...map.keys()]).toEqual(["catalog-discovery/antigravity"])
  })

  test("no-catalog: a session without a carrier writes a receipt and no model evidence", async () => {
    const engine = fakeEngine({ session: async () => ({ sessionId: "foreign-empty" }) })
    const { map, storage } = memoryStorage()
    const result = await runOne(candidate({ engine }), storage)
    expect(result.receipt?.outcome).toBe("no-catalog")
    expect(result.receipt?.teardown).toBe("session-closed+process-closed")
    expect(map.get(catalogEvidenceKey("devin"))).toBeUndefined()
  })

  test("auth-required: an auth-class session/new is observed without an authenticate call or auth-state write", async () => {
    const error = Object.assign(new Error("Authentication required"), {
      code: -32000,
      wireMessage: "Authentication required",
      failureClass: "auth",
    })
    const engine = fakeEngine({ session: async () => Promise.reject(error) })
    const { map, storage } = memoryStorage()
    const result = await runOne(candidate({ engine }), storage)
    expect(result.receipt?.outcome).toBe("auth-required")
    expect(engine.calls).toEqual(["session/new", "close"])
    expect([...map.keys()].sort()).toEqual(["catalog-discovery/devin"])
  })

  test("signed-out: a recorded state skips the probe entirely and still writes a receipt", async () => {
    let prepared = 0
    const { map, storage } = memoryStorage()
    const result = await runOne(
      candidate({
        skip: "signed-out",
        prepare: () => {
          prepared += 1
          return { spawn: async () => fakeEngine() }
        },
      }),
      storage,
    )
    expect(prepared).toBe(0)
    expect(result.receipt).toMatchObject({
      outcome: "auth-required",
      teardown: "not-spawned",
      detail: "recorded signed-out state — no probe attempted",
    })
    expect(map.get(catalogDiscoveryKey("devin"))).toBeDefined()
  })

  test("timeout: a blocked session/new is bounded, classified and the process is closed", async () => {
    const engine = fakeEngine({ session: () => new Promise<NewSessionResult>(() => { }) })
    const { map, storage } = memoryStorage()
    const started = Date.now()
    const result = await runOne(candidate({ engine, timeoutMs: 40 }), storage)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result.receipt?.outcome).toBe("timeout")
    expect(result.receipt?.teardown).toBe("process-closed")
    expect(engine.calls).toEqual(["session/new", "close"])
    expect(map.get(catalogEvidenceKey("devin"))).toBeUndefined()
  })

  test("timeout: an unanswered advertised session/close still reaps the process", async () => {
    const engine = fakeEngine({ closeSession: () => new Promise<boolean>(() => { }) })
    const { map, storage } = memoryStorage()
    const result = await runOne(candidate({ engine, timeoutMs: 40 }), storage)

    expect(result.receipt).toMatchObject({ outcome: "timeout", teardown: "close-failed" })
    expect(engine.calls).toEqual(["session/new", "close"])
    expect(map.get(catalogEvidenceKey("devin"))).toBeUndefined()
  }, 2_000)

  test("abort between spawn and session creation leaves no engine and no evidence", async () => {
    const controller = new AbortController()
    const engine = fakeEngine({ session: () => new Promise<NewSessionResult>(() => { }) })
    setTimeout(() => controller.abort(new Error("setup aborted")), 10)
    const { map, storage } = memoryStorage()
    const result = await runOne(candidate({ engine }), storage, { signal: controller.signal })
    expect(result.receipt?.outcome).toBe("failed")
    expect(result.receipt?.teardown).toBe("process-closed")
    expect(engine.calls).toContain("close")
    expect(map.get(catalogEvidenceKey("devin"))).toBeUndefined()
  })

  test("late spawn: a spawn that resolves after abort is closed before the receipt and the receipt records the close", async () => {
    const controller = new AbortController()
    const engine = fakeEngine()
    const { storage } = memoryStorage()
    setTimeout(() => controller.abort(new Error("setup aborted")), 10)
    const result = await runOne(
      candidate({
        prepare: () => ({
          spawn: async () => {
            await new Promise((resolve) => setTimeout(resolve, 40))
            return engine
          },
        }),
      }),
      storage,
      { signal: controller.signal },
    )
    expect(result.receipt?.outcome).toBe("failed")
    expect(result.receipt?.teardown).toBe("process-closed")
    expect(engine.calls).toEqual(["close"])
    expect(engine.newSessionCalls).toEqual([])
  })

  test("late spawn: a late close failure is reflected in the final receipt", async () => {
    const controller = new AbortController()
    const journal: string[] = []
    const engine = fakeEngine({ close: async () => Promise.reject(new Error("late reap refused")) })
    const { storage } = memoryStorage()
    setTimeout(() => controller.abort(new Error("setup aborted")), 10)
    const result = await runOne(
      candidate({
        prepare: () => ({
          spawn: async () => {
            await new Promise((resolve) => setTimeout(resolve, 30))
            return engine
          },
        }),
      }),
      storage,
      { signal: controller.signal, journal: (subject, detail) => journal.push(`${subject}: ${detail}`) },
    )
    expect(result.receipt?.outcome).toBe("failed")
    expect(result.receipt?.teardown).toBe("close-failed")
    expect(engine.calls).toEqual(["close"])
    expect(journal.join("\n")).toContain("owned-process-close failed")
  })

  test("late spawn rejection after abort settles once without an unhandled rejection", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      if (reason instanceof Error && reason.message === "late spawn refused") unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      const controller = new AbortController()
      const { storage } = memoryStorage()
      setTimeout(() => controller.abort(new Error("setup aborted")), 10)
      const result = await runOne(
        candidate({
          prepare: () => ({
            spawn: () =>
              new Promise<CatalogDiscoveryEngine>((_resolve, reject) => {
                setTimeout(() => reject(new Error("late spawn refused")), 40)
              }),
          }),
        }),
        storage,
        { signal: controller.signal },
      )
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(result.receipt?.outcome).toBe("failed")
      expect(result.receipt?.teardown).toBe("not-spawned")
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  test("an unsettled spawn is never recorded as process-closed and teardown stays bounded", async () => {
    const started = Date.now()
    const journal: string[] = []
    const { storage } = memoryStorage()
    const result = await runOne(
      candidate({
        timeoutMs: 30,
        prepare: () => ({ spawn: () => new Promise<CatalogDiscoveryEngine>(() => { }) }),
      }),
      storage,
      { journal: (subject, detail) => journal.push(`${subject}: ${detail}`) },
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result.receipt?.outcome).toBe("timeout")
    expect(result.receipt?.teardown).toBe("close-failed")
    expect(journal.join("\n")).toContain("process closure unconfirmed")
  }, 3_000)

  test("an injected out-of-range timeout is clamped once into the deadline and the stored receipt", async () => {
    const low = memoryStorage()
    const clampedLow = await runOne(candidate({ timeoutMs: 1 }), low.storage)
    expect(clampedLow.receipt?.timeoutMs).toBe(100)
    expect(parseCatalogDiscoveryReceipt(low.map.get(catalogDiscoveryKey("devin")))?.timeoutMs).toBe(100)

    const high = memoryStorage()
    const clampedHigh = await runOne(candidate({ timeoutMs: 60_000 }), high.storage)
    expect(clampedHigh.receipt?.timeoutMs).toBe(15_000)
    expect(parseCatalogDiscoveryReceipt(high.map.get(catalogDiscoveryKey("devin")))?.timeoutMs).toBe(15_000)

    const invalid = memoryStorage()
    const fallback = await runOne(candidate({ timeoutMs: Number.POSITIVE_INFINITY }), invalid.storage)
    expect(fallback.receipt?.timeoutMs).toBe(15_000)
    expect(parseCatalogDiscoveryReceipt(invalid.map.get(catalogDiscoveryKey("devin")))?.timeoutMs).toBe(15_000)
  })

  test("close-failure: a failing session/close is honest in the teardown and the process still closes", async () => {
    const journal: string[] = []
    const engine = fakeEngine({ closeSession: async () => Promise.reject(new Error("close refused")) })
    const { storage } = memoryStorage()
    const result = await runOne(candidate({ engine }), storage, {
      journal: (subject, detail) => journal.push(`${subject}: ${detail}`),
    })
    expect(result.receipt?.outcome).toBe("observed")
    expect(result.receipt?.teardown).toBe("close-failed")
    expect(engine.calls).toContain("close")
    expect(journal.join("\n")).toContain("session/close failed")
  })

  test("close-failure: a failing process close is honest and journaled", async () => {
    const journal: string[] = []
    const engine = fakeEngine({ close: async () => Promise.reject(new Error("reap refused")) })
    const { storage } = memoryStorage()
    const result = await runOne(candidate({ engine }), storage, {
      journal: (subject, detail) => journal.push(`${subject}: ${detail}`),
    })
    expect(result.receipt?.teardown).toBe("close-failed")
    expect(journal.join("\n")).toContain("owned-process-close failed")
  })
})

describe("catalog discovery runner — suppression", () => {
  test("fresh same-scope evidence suppresses a second boot; a failed receipt suppresses retries for five minutes; scope changes invalidate", async () => {
    const first = fakeEngine()
    const { map, storage } = memoryStorage()
    const observed = await runOne(candidate({ engine: first }), storage)
    expect(observed.receipt?.outcome).toBe("observed")
    let secondSpawned = 0
    const second = await runOne(
      candidate({
        prepare: () => {
          secondSpawned += 1
          return { spawn: async () => fakeEngine() }
        },
      }),
      storage,
    )
    expect(second.suppressed).toBe(true)
    expect(secondSpawned).toBe(0)

    const failedStorage = memoryStorage()
    const failing = () => fakeEngine({ session: async () => Promise.reject(new Error("vendor refused")) })
    const failed = await runOne(candidate({ engine: failing() }), failedStorage.storage)
    expect(failed.receipt?.outcome).toBe("failed")
    let retried = 0
    const suppressed = await runOne(
      candidate({
        prepare: () => {
          retried += 1
          return { spawn: async () => failing() }
        },
      }),
      failedStorage.storage,
    )
    expect(suppressed.suppressed).toBe(true)
    expect(retried).toBe(0)
    const changed = await runOne(
      candidate({
        authEpoch: 1,
        prepare: () => {
          retried += 1
          return { spawn: async () => failing() }
        },
      }),
      failedStorage.storage,
    )
    expect(changed.suppressed).toBe(false)
    expect(retried).toBe(1)
    // Each variant below changes exactly one scope field from the receipt the
    // previous run just stored at the same auth epoch.
    let movedSpawns = 0
    const moved = await runOne(
      candidate({
        authEpoch: 1,
        cwd: "/workspace-2",
        prepare: () => {
          movedSpawns += 1
          return { spawn: async () => failing() }
        },
      }),
      failedStorage.storage,
    )
    expect(moved.suppressed).toBe(false)
    expect(movedSpawns).toBe(1)
    let stampSpawns = 0
    const rebuilt = await runOne(
      candidate({
        authEpoch: 1,
        cwd: "/workspace-2",
        acpBinary: { ...BINARY, version: "2.0.0" },
        prepare: () => {
          stampSpawns += 1
          return { spawn: async () => failing() }
        },
      }),
      failedStorage.storage,
    )
    expect(rebuilt.suppressed).toBe(false)
    expect(stampSpawns).toBe(1)
    expect(map.get(catalogDiscoveryKey("devin"))).toBeDefined()
  })

  test("a malformed receipt never suppresses the next probe", async () => {
    const { storage } = memoryStorage({
      [catalogDiscoveryKey("devin")]: { v: 1, harness: "devin", attemptedAt: "not-a-timestamp", outcome: "failed" },
    })
    let spawns = 0
    const result = await runOne(candidate({
      prepare: () => {
        spawns += 1
        return { spawn: async () => fakeEngine() }
      },
    }), storage)
    expect(result.suppressed).toBe(false)
    expect(spawns).toBe(1)
  })

  test("cross-Harness and malformed evidence never suppress a probe or seed its observation tail", async () => {
    const foreignEvidence = {
      v: 1,
      harness: "antigravity",
      acpBinary: BINARY,
      authEpoch: 0,
      cwd: "/workspace",
      observedAt: T0.toISOString(),
      models: ["foreign-model"],
      updates: [
        {
          source: "session/new",
          observedAt: T0.toISOString(),
          foreignSessionID: "foreign-1",
          harness: "antigravity",
          acpBinary: BINARY,
          authEpoch: 0,
          cwd: "/workspace",
          model: { choices: ["foreign-model"] },
        },
      ],
    }
    const foreignReceipt = {
      v: 1,
      harness: "antigravity",
      attemptedAt: T0.toISOString(),
      outcome: "failed",
      source: "session/new",
      timeoutMs: 1_000,
      teardown: "process-closed",
      acpBinary: BINARY,
      authEpoch: 0,
      cwd: "/workspace",
      disclosure: ["diagnostic"],
    }
    const malformedEvidence = { v: 1, harness: "devin", updates: [{ source: "session/new" }] }

    const { map, storage } = memoryStorage({
      [catalogEvidenceKey("devin")]: foreignEvidence,
      [catalogDiscoveryKey("devin")]: foreignReceipt,
    })
    const engine = fakeEngine()
    const result = await runOne(candidate({ engine }), storage)

    expect(result.suppressed).toBe(false)
    expect(engine.newSessionCalls).toHaveLength(1)
    const written = parseCatalogEvidence(map.get(catalogEvidenceKey("devin")))
    expect(written?.harness).toBe("devin")
    expect(written?.models).toEqual(["model-a", "model-b"])
    expect(written?.updates.every((row) => row.harness === "devin")).toBe(true)
    expect(written?.updates.flatMap((row) => row.model?.choices ?? [])).not.toContain("foreign-model")

    const malformed = memoryStorage({ [catalogEvidenceKey("devin")]: malformedEvidence })
    const malformedEngine = fakeEngine()
    const malformedResult = await runOne(candidate({ engine: malformedEngine }), malformed.storage)
    expect(malformedResult.suppressed).toBe(false)
    expect(malformedEngine.newSessionCalls).toHaveLength(1)
  })
})

describe("catalog discovery runner — single flight", () => {
  test("joins only an identical full artifact scope and starts a new run when digest, version, auth or workspace changes", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const spawns: string[] = []
    const prepared = (label: string) => () => ({
      spawn: async () => {
        spawns.push(label)
        await gate
        return fakeEngine()
      },
    })
    type Stamp = NonNullable<CatalogDiscoveryCandidate["acpBinary"]>
    const identity = (sha256: string): NonNullable<Stamp["identity"]> => ({
      path: "/fake/acp",
      realpath: "/fake/acp",
      sha256,
      dependencies: [],
    })
    const withStamp = (label: string, stamp: Stamp, authEpoch = 0, cwd = "/workspace"): CatalogDiscoveryCandidate => ({
      harness: "devin",
      profile: { effortOptionIds: ["thought_level"] },
      acpBinary: stamp,
      authEpoch,
      cwd,
      prepare: prepared(label),
    })
    const storage = memoryStorage().storage
    const runs = [
      runCatalogDiscovery({ candidates: [withStamp("base", BINARY)], storage, now: () => T0 }),
      runCatalogDiscovery({ candidates: [withStamp("joined", BINARY)], storage, now: () => T0 }),
      runCatalogDiscovery({
        candidates: [withStamp("digest", { ...BINARY, identity: identity("a".repeat(64)) })],
        storage,
        now: () => T0,
      }),
      runCatalogDiscovery({ candidates: [withStamp("version", { ...BINARY, version: "2.0.0" })], storage, now: () => T0 }),
      runCatalogDiscovery({ candidates: [withStamp("auth", BINARY, 1)], storage, now: () => T0 }),
      runCatalogDiscovery({ candidates: [withStamp("workspace", BINARY, 0, "/workspace-2")], storage, now: () => T0 }),
    ]

    await new Promise((resolve) => setTimeout(resolve, 0))
    try {
      expect([...spawns].sort()).toEqual(["auth", "base", "digest", "version", "workspace"])
    } finally {
      release()
      await Promise.all(runs)
    }
  })
})

describe("buildScopedCatalogEvidence — H-3 ring-buffer & per-model LKG witness retention", () => {
  test("more than 8 (and more than 32) noisy probe rows never evict a previously witnessed model's effort variants or vendorCatalog", () => {
    const agyBinary = { path: "/usr/local/bin/agy", version: "1.6.1" }
    const advertised = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-pro-orchestrator"]
    let doc = buildScopedCatalogEvidence({
      harness: "antigravity",
      acpBinary: agyBinary,
      authEpoch: 22,
      accountId: "acct_1",
      cwd: "/workspace",
      catalog: {
        foreignSessionID: "agy-seed",
        observedAt: "2026-12-20T11:00:00.000Z",
        models: advertised,
        currentModel: "gemini-4-neon",
        modes: [],
        currentMode: null,
        thinking: ["low", "medium", "high", "xhigh"],
        currentThinking: "xhigh",
        permissions: [],
        currentPermissions: null,
        sessionAuthVerified: true,
        vendorCatalog: {
          availableModelIds: [
            "gemini-4-neon-low",
            "gemini-4-neon-medium",
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-4-hydrogen-low",
            "gemini-4-hydrogen-medium",
            "gemini-4-hydrogen-high",
            "gemini-4-hydrogen-xhigh",
            "gemini-pro-orchestrator",
          ],
        },
      },
    })

    // Append 40 noisy probe rows without thinking/vendorCatalog on an effortless model.
    for (let i = 1; i <= 40; i++) {
      doc = buildScopedCatalogEvidence({
        harness: "antigravity",
        acpBinary: agyBinary,
        authEpoch: 22,
        accountId: "acct_1",
        cwd: "/workspace",
        priorUpdates: doc.updates,
        catalog: {
          foreignSessionID: `agy-noisy-${i}`,
          observedAt: new Date(Date.parse("2026-12-20T11:00:00.000Z") + i * 1_000).toISOString(),
          models: advertised,
          currentModel: "gemini-pro-orchestrator",
          modes: [],
          currentMode: null,
          thinking: [],
          currentThinking: null,
          permissions: [],
          currentPermissions: null,
          sessionAuthVerified: true,
        },
      })
    }

    const parsed = parseCatalogEvidence(doc)
    expect(parsed).toBeDefined()
    // Bounded tail + preserved overflow LKG anchor, strictly chronological.
    expect(parsed!.updates.length).toBeGreaterThan(8)
    expect(parsed!.updates.length).toBeLessThanOrEqual(40)
    const timestamps = parsed!.updates.map((u) => u.observedAt)
    expect(timestamps).toEqual([...timestamps].sort())

    const projected = projectCatalogToProviderModels(antigravityProfile, "provider-catalog", parsed)
    expect(projected.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["gemini-pro-orchestrator"]?.variants).toEqual([])
  })
})

describe("catalog discovery runner — explicit negative session auth", () => {
  for (const variant of [
    { label: "with carrier", withCarrier: true },
    { label: "without carrier", withCarrier: false },
  ] as const) {
    test(`negative session/new ${variant.label} persists negative evidence, classifies auth-required, throttles, then retries`, async () => {
      let currentNow = new Date(T0.getTime())
      let attempt = 0
      const { map, storage } = memoryStorage()
      const probeCandidate = candidate({
        prepare: () => ({
          spawn: async () =>
            fakeEngine({
              session: async () => {
                attempt += 1
                const base = variant.withCarrier ? catalogSession(`foreign-${attempt}`) : { sessionId: `foreign-${attempt}` }
                return {
                  ...base,
                  latestAuthStatus: {
                    state: attempt <= 2 ? "unauthenticated" : "authenticated",
                    source: "auth/status_update",
                  },
                }
              },
            }),
        }),
      })

      const [first] = await runCatalogDiscovery({ candidates: [probeCandidate], storage, now: () => currentNow })
      expect(first?.receipt?.outcome).toBe("auth-required")
      const savedNeg = parseCatalogEvidence(map.get(catalogEvidenceKey("devin")))
      expect(savedNeg?.sessionAuthVerified).toBe(false)
      expect(savedNeg?.updates.at(-1)?.sessionAuthVerified).toBe(false)
      expect(attempt).toBe(1)

      currentNow = new Date(T0.getTime() + 60_000)
      const [throttled] = await runCatalogDiscovery({ candidates: [probeCandidate], storage, now: () => currentNow })
      expect(throttled?.suppressed).toBe(true)
      expect(attempt).toBe(1)

      currentNow = new Date(T0.getTime() + 5 * 60_000)
      const [retried] = await runCatalogDiscovery({ candidates: [probeCandidate], storage, now: () => currentNow })
      expect(retried?.suppressed).toBe(false)
      expect(retried?.receipt?.outcome).toBe("auth-required")
      expect(attempt).toBe(2)

      currentNow = new Date(T0.getTime() + 10 * 60_000)
      const [recovered] = await runCatalogDiscovery({ candidates: [probeCandidate], storage, now: () => currentNow })
      expect(recovered?.suppressed).toBe(false)
      expect(recovered?.receipt?.outcome).toBe(variant.withCarrier ? "observed" : "no-catalog")
      expect(attempt).toBe(3)
      if (variant.withCarrier) {
        expect(parseCatalogEvidence(map.get(catalogEvidenceKey("devin")))?.sessionAuthVerified).toBe(true)
      }
    })
  }
})
