import { describe, expect, test } from "bun:test"
import { Agent, Model, Provider } from "@opencode/plugin"
import plugin from "../index"
import type { SessionUpdate } from "../src/acp"
import type { CatalogEvidence } from "../src/acp-session-core"
import { createCatalogPublisher, type CatalogPublishScope } from "../src/delegation/catalog-publish"
import {
  attachChildLineageToCompaction,
  collectDirectChildLineageIndex,
  type SessionLineageApi,
} from "../src/delegation/child-lineage-index"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile, REGISTERED_PROFILES } from "../src/harness-profile"
import { foldWindow } from "../src/opencode/native-checkpoint"
import { decodeUsageCost, projectTurnUsage } from "../src/opencode/runtime/turn-stream-usage"
import { asPlainRecord } from "../src/protocol/plain-record"
import { hostDoubleCalls, pluginHostDouble } from "./support/plugin-host"

const usageUpdate = (fields: { readonly used?: number; readonly size?: number }): SessionUpdate => ({
  sessionUpdate: "usage_update",
  ...fields,
})

const promptOccupancySum = (usage: ReturnType<typeof projectTurnUsage>): number =>
  (usage.inputTokens.noCache ?? 0) +
  (usage.inputTokens.cacheRead ?? 0) +
  (usage.inputTokens.cacheWrite ?? 0)

describe("ACP-V2-56 Unit 1: per-step context-fill vs cumulative turn usage accounting", () => {
  test("clamps multi-step cumulative cacheRead (1.46M–3.39M) to observed usage_update.used while enforcing compaction sum invariant and retaining raw.cumulativeUsage", () => {
    const step1 = projectTurnUsage(
      {
        inputTokens: 24_000,
        cachedReadTokens: 1_460_000,
        cachedWriteTokens: 5_000,
        outputTokens: 4_200,
      },
      undefined,
      usageUpdate({ used: 183_361, size: 1_000_000 }),
    )

    expect(step1.inputTokens.total).toBe(183_361)
    expect(promptOccupancySum(step1)).toBe(183_361)
    expect(step1.inputTokens.cacheWrite).toBe(5_000)
    expect(step1.inputTokens.cacheRead).toBe(178_361)
    expect(step1.inputTokens.noCache).toBe(0)
    expect(step1.outputTokens).toEqual({ total: 4_200, text: 4_200, reasoning: undefined })

    const raw1 = asPlainRecord(step1.raw)
    expect(asPlainRecord(raw1?.cumulativeUsage)).toEqual({
      inputTokens: 24_000,
      cachedReadTokens: 1_460_000,
      cachedWriteTokens: 5_000,
      outputTokens: 4_200,
    })

    const step2 = projectTurnUsage(
      {
        inputTokens: 52_000,
        cachedReadTokens: 3_390_000,
        outputTokens: 9_800,
      },
      step1,
      usageUpdate({ used: 183_361, size: 1_000_000 }),
    )

    expect(step2.inputTokens.total).toBe(183_361)
    expect(promptOccupancySum(step2)).toBe(183_361)
    expect(step2.inputTokens.cacheRead).toBe(183_361)
    expect(step2.inputTokens.cacheWrite).toBeUndefined()
    expect(step2.inputTokens.noCache).toBe(0)
    expect(asPlainRecord(asPlainRecord(step2.raw)?.cumulativeUsage)).toEqual({
      inputTokens: 52_000,
      cachedReadTokens: 3_390_000,
      outputTokens: 9_800,
    })
  })

  test("settlement PromptResponse.usage without update preserves earlier usage_update.used and never overwrites with raw cumulative totals", () => {
    // Path A: usage_update carried used/size with empty token meta, then PromptResponse.usage lands without update.
    const observed = projectTurnUsage(
      {},
      undefined,
      usageUpdate({ used: 183_361, size: 1_000_000 }),
    )
    expect(observed.inputTokens).toEqual({
      total: 183_361,
      noCache: 183_361,
      cacheRead: undefined,
      cacheWrite: undefined,
    })

    const settledA = projectTurnUsage(
      {
        inputTokens: 31_000,
        cachedReadTokens: 2_250_000,
        cachedWriteTokens: 8_000,
        outputTokens: 6_100,
      },
      observed,
    )
    expect(settledA.inputTokens.total).toBe(183_361)
    expect(promptOccupancySum(settledA)).toBe(183_361)
    expect(settledA.inputTokens.cacheWrite).toBe(8_000)
    expect(settledA.inputTokens.cacheRead).toBe(175_361)
    expect(settledA.inputTokens.noCache).toBe(0)
    expect(asPlainRecord(asPlainRecord(settledA.raw)?.cumulativeUsage)).toEqual({
      inputTokens: 31_000,
      cachedReadTokens: 2_250_000,
      cachedWriteTokens: 8_000,
      outputTokens: 6_100,
    })

    // Path B: usage_update carried cumulative tokens + used, then PromptResponse.usage lands with higher cumulative totals and no update.
    const streamed = projectTurnUsage(
      {
        inputTokens: 1_500_000,
        cachedReadTokens: 1_460_000,
        outputTokens: 3_000,
      },
      undefined,
      usageUpdate({ used: 183_361, size: 1_000_000 }),
    )
    const settledB = projectTurnUsage(
      {
        inputTokens: 3_420_000,
        cachedReadTokens: 3_390_000,
        outputTokens: 7_500,
      },
      streamed,
    )
    expect(settledB.inputTokens.total).toBe(183_361)
    expect(promptOccupancySum(settledB)).toBe(183_361)
    expect(settledB.outputTokens.total).toBe(7_500)
    expect(asPlainRecord(asPlainRecord(settledB.raw)?.cumulativeUsage)).toEqual({
      inputTokens: 3_420_000,
      cachedReadTokens: 3_390_000,
      outputTokens: 7_500,
    })
  })

  test("omits prompt-occupancy fields when cumulative cacheRead or inputTokens exceeds context size without used, retaining raw.cumulativeUsage", () => {
    const sizeOnly = projectTurnUsage(
      {
        inputTokens: 40_000,
        cachedReadTokens: 2_840_000,
        cachedWriteTokens: 12_000,
        outputTokens: 5_400,
      },
      undefined,
      usageUpdate({ size: 1_000_000 }),
    )

    expect(sizeOnly.inputTokens).toEqual({
      total: undefined,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    })
    expect(promptOccupancySum(sizeOnly)).toBe(0)
    expect(sizeOnly.outputTokens).toEqual({ total: 5_400, text: 5_400, reasoning: undefined })
    expect(asPlainRecord(asPlainRecord(sizeOnly.raw)?.cumulativeUsage)).toEqual({
      inputTokens: 40_000,
      cachedReadTokens: 2_840_000,
      cachedWriteTokens: 12_000,
      outputTokens: 5_400,
    })

    // Also when size was observed earlier on the turn and PromptResponse.usage arrives without update.
    const priorSize = projectTurnUsage({}, undefined, usageUpdate({ size: 1_000_000 }))
    const overflowSettled = projectTurnUsage(
      { inputTokens: 1_460_000, outputTokens: 2_100 },
      priorSize,
    )
    expect(overflowSettled.inputTokens).toEqual({
      total: undefined,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    })
    expect(asPlainRecord(asPlainRecord(overflowSettled.raw)?.cumulativeUsage)).toEqual({
      inputTokens: 1_460_000,
      outputTokens: 2_100,
    })
  })

  test("Pass-1 regression (Fix #7): used-only frames populate inputTokens across steps and decodeUsageCost strips control chars and caps currency <= 16 chars", () => {
    const first = projectTurnUsage({}, undefined, usageUpdate({ used: 120_000, size: 1_000_000 }))
    expect(first.inputTokens).toEqual({
      total: 120_000,
      noCache: 120_000,
      cacheRead: undefined,
      cacheWrite: undefined,
    })
    const second = projectTurnUsage({}, first, usageUpdate({ used: 185_000, size: 1_000_000 }))
    expect(second.inputTokens).toEqual({
      total: 185_000,
      noCache: 185_000,
      cacheRead: undefined,
      cacheWrite: undefined,
    })
    const settledOutputOnly = projectTurnUsage({ outputTokens: 450 }, second)
    expect(settledOutputOnly.inputTokens).toEqual({
      total: 185_000,
      noCache: 185_000,
      cacheRead: undefined,
      cacheWrite: undefined,
    })
    expect(settledOutputOnly.outputTokens).toEqual({ total: 450, text: 450, reasoning: undefined })

    expect(decodeUsageCost({ amount: 0.42, currency: "\n\tUSD\u0000 " })).toEqual({ amount: 0.42, currency: "USD" })
    expect(decodeUsageCost({ amount: 0.42, currency: "\n\u0007\t   " })).toBeUndefined()
    const longCurrency = decodeUsageCost({ amount: 1.5, currency: "SUPER_LONG_CURRENCY_CODE_999" })
    expect(longCurrency?.currency.length).toBeLessThanOrEqual(16)
    expect(longCurrency).toEqual({ amount: 1.5, currency: "SUPER_LONG_CURRE" })
  })

  test("preserves truthful single-step Devin inclusive usage and Anthropic-style Claude ACP exclusive cache accounting without zeroing noCache", () => {
    // Devin single-step inclusive: inputTokens (400) includes cachedRead (50) + cachedWrite (20) => noCache = 330.
    const devin = projectTurnUsage(
      {
        inputTokens: 400,
        cachedReadTokens: 50,
        cachedWriteTokens: 20,
        outputTokens: 100,
        reasoningTokens: 10,
        creditCost: 0.12,
      },
      undefined,
      usageUpdate({ used: 500, size: 200_000 }),
    )
    expect(devin.inputTokens).toEqual({
      total: 400,
      noCache: 330,
      cacheRead: 50,
      cacheWrite: 20,
    })
    expect(promptOccupancySum(devin)).toBe(400)
    expect(devin.outputTokens).toEqual({ total: 100, text: 90, reasoning: 10 })
    expect(asPlainRecord(devin.raw)).toEqual({ creditCost: 0.12 })

    // Anthropic-style Claude ACP single-step: inputTokens (1_200) is non-cached and cachedReadTokens (84_000) is separate within 200k window.
    const claude = projectTurnUsage(
      {
        inputTokens: 1_200,
        cachedReadTokens: 84_000,
        cachedWriteTokens: 4_800,
        outputTokens: 1_500,
      },
      undefined,
      usageUpdate({ size: 200_000 }),
    )
    expect(claude.inputTokens).toEqual({
      total: 90_000,
      noCache: 1_200,
      cacheRead: 84_000,
      cacheWrite: 4_800,
    })
    expect(promptOccupancySum(claude)).toBe(90_000)
    expect(claude.outputTokens).toEqual({ total: 1_500, text: 1_500, reasoning: undefined })
  })
})

describe("ACP-V2-56 Unit 2: evidence-backed limit.context and truthful non-zero limit.output", () => {
  const scopeFor = (harness: string): CatalogPublishScope => ({
    harness,
    acpBinary: { path: `/fake/${harness}`, version: "1.0.0" },
    authEpoch: 3,
    cwd: "/fake/workspace",
  })

  const devinSeed = (withUsageBound: boolean): CatalogEvidence => ({
    v: 1,
    harness: "devin",
    acpBinary: { path: "/fake/devin", version: "1.0.0" },
    authEpoch: 3,
    cwd: "/fake/workspace",
    observedAt: "2026-12-21T00:00:00.000Z",
    models: ["swe-2-high"],
    currentModel: "swe-2-high",
    thinking: ["medium", "high", "max"],
    updates: [
      {
        source: "session/new",
        observedAt: "2026-12-21T00:00:00.000Z",
        foreignSessionID: "dev-ses-1",
        harness: "devin",
        acpBinary: { path: "/fake/devin", version: "1.0.0" },
        authEpoch: 3,
        cwd: "/fake/workspace",
        model: { choices: ["swe-2-high"], current: "swe-2-high" },
        thinking: { choices: ["medium", "high", "max"], current: "high" },
      },
      ...(withUsageBound
        ? [
            {
              source: "usage_update" as const,
              observedAt: "2026-12-21T00:01:00.000Z",
              foreignSessionID: "dev-ses-1",
              harness: "devin",
              acpBinary: { path: "/fake/devin", version: "1.0.0" },
              authEpoch: 3,
              cwd: "/fake/workspace",
              contextLimit: { model: "swe-2-high", tokens: 200_000 },
            },
          ]
        : []),
    ],
  })

  test("keeps limit.context strictly evidence-backed (0 when unobserved) and publishes conservative non-zero limit.output on active projected models across all registered profiles", () => {
    const devinRows = createCatalogPublisher({
      profile: devinProfile,
      catalog: { seed: devinSeed(false), scope: () => scopeFor("devin") },
      provider: () => undefined,
      journalDrift: () => undefined,
    }).inventory()

    expect(devinRows.length).toBeGreaterThanOrEqual(2)
    for (const row of devinRows) {
      expect(row.limit.context).toBe(0)
      expect(row.limit.output).toBe(16_384)
    }

    const boundRows = createCatalogPublisher({
      profile: devinProfile,
      catalog: { seed: devinSeed(true), scope: () => scopeFor("devin") },
      provider: () => undefined,
      journalDrift: () => undefined,
    }).inventory()
    const carrier = boundRows.find((row) => String(row.id) === "swe-2-high")
    expect(carrier?.limit.context).toBe(200_000)
    expect(carrier?.limit.output).toBe(16_384)

    for (const profile of REGISTERED_PROFILES) {
      const rows = createCatalogPublisher({
        profile,
        catalog: { scope: () => scopeFor(profile.id) },
        provider: () => undefined,
        journalDrift: () => undefined,
      }).inventory()
      expect(rows.length).toBeGreaterThanOrEqual(1)
      for (const row of rows) {
        expect(row.limit.context).toBe(0)
        expect(row.limit.output).toBe(16_384)
      }
    }

    const agyRows = createCatalogPublisher({
      profile: antigravityProfile,
      catalog: { scope: () => scopeFor(antigravityProfile.id) },
      provider: () => undefined,
      journalDrift: () => undefined,
    }).inventory()
    expect(agyRows[0]?.limit).toEqual({ context: 0, output: 16_384 })
  })

  test("respects profile defaultOutputLimit overrides and publishes output 0 when disabled or in deny mode", () => {
    const customRows = createCatalogPublisher({
      profile: { ...devinProfile, defaultOutputLimit: 32_768 },
      catalog: { scope: () => scopeFor("devin") },
      provider: () => undefined,
      journalDrift: () => undefined,
    }).inventory()
    expect(customRows[0]?.limit).toEqual({ context: 0, output: 32_768 })

    const disabledRows = createCatalogPublisher({
      profile: devinProfile,
      catalog: { scope: () => scopeFor("devin") },
      provider: () => undefined,
      enabled: () => false,
      journalDrift: () => undefined,
    }).inventory()
    expect(disabledRows[0]?.limit).toEqual({ context: 0, output: 0 })

    const denyRows = createCatalogPublisher({
      profile: { ...devinProfile, id: "deny-test", provider: "deny-test", delegatedMode: "deny" },
      catalog: { scope: () => scopeFor("deny-test") },
      provider: () => undefined,
      journalDrift: () => undefined,
    }).inventory()
    expect(denyRows[0]?.limit).toEqual({ context: 0, output: 0 })
  })
})

describe("ACP-V2-56 Unit 3: bounded linear compaction fold", () => {
  const MAX_BYTES = 128 * 1024

  const makeCheckpointMessage = (id: string, summary: string, recent: string) => ({
    id,
    role: "user",
    content: `<conversation-checkpoint>\n${summary}\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>`,
  })

  const makeToolWindow = (prefix: string, pairs: number, toolPayloadChars: number) => {
    const rows: Array<Record<string, unknown>> = [
      { id: `${prefix}_u0`, role: "user", content: `${prefix} earliest user goal: ship linear compaction` },
    ]
    for (let i = 1; i <= pairs; i += 1) {
      rows.push({
        id: `${prefix}_a${i}`,
        role: "assistant",
        content: [
          { type: "text", text: `${prefix} step ${i} progress note` },
          { type: "tool-call", id: `${prefix}_tc_${i}`, name: "read", input: { path: `src/file-${i}.ts` } },
        ],
      })
      rows.push({
        id: `${prefix}_t${i}`,
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: `${prefix}_tc_${i}`,
            name: "read",
            result: {
              type: "text",
              value: `${prefix}_MARKER_${i}_` + "x".repeat(toolPayloadChars),
            },
          },
        ],
      })
    }
    rows.push({
      id: `${prefix}_afinal`,
      role: "assistant",
      content: `${prefix} newest tail progress: wave completed`,
    })
    return rows
  }

  test("three consecutive foldWindow compactions stay strictly <= 128 KiB with zero verbatim prior-transcript re-nesting and 2,000-char tool output caps", () => {
    const f1 = foldWindow({
      sessionID: "ses_linear",
      kind: "unbound",
      messages: makeToolWindow("w1", 25, 12_000),
      harness: "antigravity",
    })
    expect(f1.kind).toBe("folded")
    if (f1.kind !== "folded") return

    expect(Buffer.byteLength(f1.transcript, "utf8")).toBeLessThanOrEqual(MAX_BYTES)
    expect(f1.transcript).toContain("w1 earliest user goal: ship linear compaction")
    expect(f1.transcript).toContain("w1 newest tail progress: wave completed")
    // Tool output > 2,000 chars must be truncated with an explicit marker rather than embedded verbatim.
    expect(f1.transcript).toContain("chars truncated]")
    expect(f1.transcript).not.toContain("x".repeat(2_500))

    const f2 = foldWindow({
      sessionID: "ses_linear",
      kind: "unbound",
      messages: [
        makeCheckpointMessage("msg_c1", f1.summary, "w1_REBUILT_RECENT_TAIL"),
        ...makeToolWindow("w2", 60, 4_500),
      ],
      prior: { checkpointID: "msg_c1", transcript: f1.transcript, summary: f1.summary },
      harness: "antigravity",
    })
    expect(f2.kind).toBe("folded")
    if (f2.kind !== "folded") return

    expect(Buffer.byteLength(f2.transcript, "utf8")).toBeLessThanOrEqual(MAX_BYTES)
    expect(f2.transcript.startsWith(f1.transcript)).toBe(false)
    expect(f2.transcript).not.toContain("w1_MARKER_1_")
    expect(f2.transcript).not.toContain("<recent-context>")
    expect(f2.transcript).not.toContain("w1_REBUILT_RECENT_TAIL")
    expect(f2.transcript).toContain("w1 earliest user goal: ship linear compaction")
    expect(f2.transcript).toContain("w2 earliest user goal: ship linear compaction")
    expect(f2.transcript).toContain("w2 newest tail progress: wave completed")
    expect(f2.transcript).toMatch(/\[\.\.\.\d+ older rows omitted\]/)

    const f3 = foldWindow({
      sessionID: "ses_linear",
      kind: "unbound",
      messages: [
        makeCheckpointMessage("msg_c2", f2.summary, "w2_REBUILT_RECENT_TAIL"),
        ...makeToolWindow("w3", 60, 4_500),
      ],
      prior: { checkpointID: "msg_c2", transcript: f2.transcript, summary: f2.summary },
      harness: "antigravity",
    })
    expect(f3.kind).toBe("folded")
    if (f3.kind !== "folded") return

    expect(Buffer.byteLength(f3.transcript, "utf8")).toBeLessThanOrEqual(MAX_BYTES)
    expect(f3.transcript.startsWith(f2.transcript)).toBe(false)
    expect(f3.transcript).not.toContain("w2_MARKER_1_")
    expect(f3.transcript).toContain("w3 earliest user goal: ship linear compaction")
    expect(f3.transcript).toContain("w3 newest tail progress: wave completed")
    expect(f3.transcript).toMatch(/\[\.\.\.\d+ older rows omitted\]/)
    // Bounded linear ceiling across 3 compactions: none may grow past 128 KiB.
    expect(Math.max(
      Buffer.byteLength(f1.transcript, "utf8"),
      Buffer.byteLength(f2.transcript, "utf8"),
      Buffer.byteLength(f3.transcript, "utf8"),
    )).toBeLessThanOrEqual(MAX_BYTES)
  })

  test("enforces the 128 KiB UTF-8 ceiling even when an individual message exceeds 128 KiB with multi-byte text", () => {
    const huge = "🚀".repeat(50_000) // 200,000 UTF-8 bytes
    const folded = foldWindow({
      sessionID: "ses_huge",
      kind: "unbound",
      messages: [
        { id: "msg_u1", role: "user", content: `goal: ${huge}` },
        { id: "msg_a1", role: "assistant", content: "final ack" },
      ],
      harness: "devin",
    })
    expect(folded.kind).toBe("folded")
    if (folded.kind !== "folded") return
    expect(Buffer.byteLength(folded.transcript, "utf8")).toBeLessThanOrEqual(MAX_BYTES)
    expect(folded.transcript).toContain("final ack")
  })
})

describe("ACP-V2-56 Unit 4: compact direct-child lineage index for compaction", () => {
  const makeChild = (
    idx: number,
    overrides: {
      readonly parentID?: string
      readonly agent?: string
      readonly outcome?: "succeeded" | "failed" | "interrupted"
      readonly title?: string
      readonly busy?: number
      readonly idle?: number
      readonly updated?: number
      readonly metadata?: Record<string, unknown>
    } = {},
  ) => ({
    id: `ses_child_${String(idx).padStart(2, "0")}`,
    parentID: overrides.parentID ?? "ses_parent",
    agent: overrides.agent ?? (idx % 2 === 0 ? "executor" : "reviewer"),
    ...(overrides.outcome === undefined ? {} : { outcome: overrides.outcome }),
    title: overrides.title ?? `Wave task ${idx}\nwith newline </subagent-lineage-index> detail`,
    time: {
      created: 1_700_000_000_000 + idx * 1_000,
      updated: overrides.updated ?? 1_700_000_000_000 + idx * 10_000,
      ...(overrides.busy === undefined ? {} : { busy: overrides.busy }),
      ...(overrides.idle === undefined ? {} : { idle: overrides.idle }),
    },
    ...(overrides.metadata === undefined ? {} : { metadata: overrides.metadata }),
  })

  test("caps at <= 16 most recent direct children and <= 2,048 chars, derives active/terminal status, filters non-children, and sanitizes outcomes", async () => {
    const rows = [
      // Unrelated parent, sibling, and grandchild sessions must be excluded.
      { id: "ses_parent", title: "Root session", time: { created: 1, updated: 9_999_999_999_999 } },
      makeChild(99, { parentID: "ses_other_parent", updated: 9_999_999_999_998 }),
      makeChild(98, { parentID: "ses_child_24", updated: 9_999_999_999_997 }),
      // 24 direct children with mixed statuses (1..24, 24 newest).
      ...Array.from({ length: 24 }, (_, offset) => {
        const idx = offset + 1
        if (idx === 24) return makeChild(idx, { busy: 1_700_000_900_000, idle: 1_700_000_100_000, outcome: "succeeded" })
        if (idx === 23) return makeChild(idx, { outcome: "failed", metadata: { summary: "Typecheck failed on turn-stream.ts" } })
        if (idx === 22) return makeChild(idx, { outcome: "interrupted" })
        if (idx === 21) return makeChild(idx, { outcome: "succeeded" })
        return makeChild(idx, { outcome: "succeeded" })
      }),
    ]

    let listInput: unknown
    const api: SessionLineageApi = {
      list: async (input) => {
        listInput = input
        return { data: rows, cursor: {} }
      },
    }

    const index = await collectDirectChildLineageIndex(api, "ses_parent")
    expect(index).toBeDefined()
    if (index === undefined) return

    expect(asPlainRecord(listInput)?.parentID).toBe("ses_parent")
    expect(index.totalDirectChildren).toBe(24)
    expect(index.entries.length).toBeLessThanOrEqual(16)
    expect(index.omittedCount).toBe(24 - index.entries.length)
    expect(index.text.length).toBeLessThanOrEqual(2_048)
    expect(index.text.startsWith("<subagent-lineage-index>\n")).toBe(true)
    expect(index.text.endsWith("\n</subagent-lineage-index>")).toBe(true)

    // Newest children present with exact derived status; oldest children omitted; non-children excluded.
    expect(index.entries[0]?.sessionID).toBe("ses_child_24")
    expect(index.entries[0]?.status).toBe("running")
    expect(index.entries[1]?.sessionID).toBe("ses_child_23")
    expect(index.entries[1]?.status).toBe("failed")
    expect(index.entries[1]?.outcome).toContain("Typecheck failed on turn-stream.ts")
    expect(index.entries[2]?.sessionID).toBe("ses_child_22")
    expect(index.entries[2]?.status).toBe("interrupted")
    expect(index.text).not.toContain("ses_child_01")
    expect(index.text).not.toContain("ses_child_99")
    expect(index.text).not.toContain("ses_child_98")
    expect(index.text).toMatch(/\[\.\.\.\d+ older direct children omitted\]/)
    // Closing tag injection from untrusted child title must be stripped.
    expect(index.text.split("</subagent-lineage-index>").length).toBe(2)
  })

  test("strictly enforces the 2,048-char ceiling with oversized titles, degrades gracefully on missing/failing API, and enriches sparse rows via read-only get", async () => {
    const longChildren = Array.from({ length: 16 }, (_, i) =>
      makeChild(i + 1, {
        agent: `specialist-agent-${i + 1}`,
        outcome: "succeeded",
        title: `Very long outcome summary ${i + 1}: ` + "z".repeat(400),
      }),
    )
    const bounded = await collectDirectChildLineageIndex(
      { list: async () => ({ data: longChildren, cursor: {} }) },
      "ses_parent",
    )
    expect(bounded).toBeDefined()
    expect(bounded!.entries.length).toBeLessThanOrEqual(16)
    expect(bounded!.text.length).toBeLessThanOrEqual(2_048)

    // Sparse list item enriched via read-only get().
    let getCalls = 0
    const enriched = await collectDirectChildLineageIndex(
      {
        list: async () => ({ data: [{ id: "ses_sparse_1", parentID: "ses_parent", time: { created: 10, updated: 20 } }], cursor: {} }),
        get: async ({ sessionID }) => {
          getCalls += 1
          return {
            id: sessionID,
            parentID: "ses_parent",
            agent: "researcher",
            outcome: "succeeded",
            title: "Audited compaction seams",
            time: { created: 10, updated: 20 },
          }
        },
      },
      "ses_parent",
    )
    expect(getCalls).toBe(1)
    expect(enriched?.entries[0]?.agent).toBe("researcher")
    expect(enriched?.entries[0]?.status).toBe("succeeded")
    expect(enriched?.entries[0]?.outcome).toContain("Audited compaction seams")

    // Missing or throwing session.list degrades cleanly to undefined.
    expect(await collectDirectChildLineageIndex(undefined, "ses_parent")).toBeUndefined()
    expect(await collectDirectChildLineageIndex({}, "ses_parent")).toBeUndefined()
    expect(
      await collectDirectChildLineageIndex({ list: async () => { throw new Error("offline") } }, "ses_parent"),
    ).toBeUndefined()
    expect(
      await collectDirectChildLineageIndex({ list: async () => ({ data: [], cursor: {} }) }, "ses_parent"),
    ).toBeUndefined()
  })

  test("compaction hook attaches compact direct-child lineage index to barrier summary and metadata while leaving childless compactions unchanged", async () => {
    const runCompactionWithChildren = async (children: readonly Record<string, unknown>[]) => {
      const host = pluginHostDouble()
      Reflect.set(host.context.session, "list", async () => ({ data: children, cursor: {} }))
      const cleanup = await plugin.setup(host.context)
      try {
        const hook = hostDoubleCalls(host.context).hooks.find(
          (entry) =>
            entry.surface === "session" &&
            entry.name === "compaction" &&
            asPlainRecord(entry.scope)?.providerID === "devin",
        )
        expect(hook).toBeDefined()
        const event: {
          readonly sessionID: string
          readonly agent: ReturnType<typeof Agent.ID.make>
          readonly model: { readonly id: ReturnType<typeof Model.ID.make>; readonly providerID: ReturnType<typeof Provider.ID.make> }
          system: Array<unknown>
          tools: Record<string, unknown>
          options: Record<string, unknown>
          messages: Array<Record<string, unknown>>
          result?: { summary: string; metadata?: Record<string, unknown> }
        } = {
          sessionID: "ses_parent",
          agent: Agent.ID.make("build"),
          model: { id: Model.ID.make("swe-2"), providerID: Provider.ID.make("devin") },
          system: [],
          tools: {},
          options: {},
          messages: [
            { id: "msg_u1", role: "user", content: "Coordinate the parallel wave" },
            { id: "msg_a1", role: "assistant", content: "Wave dispatched to executor and reviewer." },
          ],
        }
        await Promise.resolve(Reflect.apply(hook!.callback, undefined, [event]))
        return event.result
      } finally {
        await cleanup?.()
      }
    }

    const withChildren = await runCompactionWithChildren([
      makeChild(1, { agent: "executor", outcome: "succeeded", title: "Implemented usage accounting" }),
      makeChild(2, { agent: "reviewer", outcome: "failed", title: "Found boundary issue" }),
    ])
    expect(withChildren).toBeDefined()
    expect(withChildren?.summary).toContain("<subagent-lineage-index>")
    expect(withChildren?.summary).toContain("ses_child_01")
    expect(withChildren?.summary).toContain("ses_child_02")
    const lineageMeta = asPlainRecord(withChildren?.metadata?.subagentLineage)
    expect(lineageMeta?.totalDirectChildren).toBe(2)
    expect(lineageMeta?.omittedCount).toBe(0)

    const childless = await runCompactionWithChildren([])
    expect(childless).toBeDefined()
    expect(childless?.summary).not.toContain("<subagent-lineage-index>")
    expect(childless?.metadata?.subagentLineage).toBeUndefined()

    const plain = { summary: "compact summary", metadata: { source: "native-delegation" } }
    expect(attachChildLineageToCompaction(plain, undefined)).toBe(plain)
    const sampleLineage = await collectDirectChildLineageIndex(
      { list: async () => ({ data: [makeChild(1, { outcome: "succeeded", title: "Done" })], cursor: {} }) },
      "ses_parent",
    )
    const once = attachChildLineageToCompaction(plain, sampleLineage)
    const twice = attachChildLineageToCompaction(once, sampleLineage)
    expect(twice.summary.split("<subagent-lineage-index>").length).toBe(2)
  })
})
