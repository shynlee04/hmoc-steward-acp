import { afterEach, describe, expect, test } from "bun:test"
import { Model, Provider } from "@opencode/plugin"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, AcpError, foreignToolUpdate, type AcpEvents, type AcpJsonObject, type InitializeResult, type McpServerEntry, type NewSessionResult, type PromptContent, type PromptOutcome, type SessionUpdate } from "../src/acp"
import { sanitizeContextReplay } from "../src/delegation/context-replay"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { antigravityProfile } from "../src/harness-antigravity"
import { RUNTIME_PROFILES, devinProfile } from "../src/harness-profile"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { createForeignSubagentReplayChannel } from "../src/opencode/foreign-subagent-replay"
import { createNativeObservations } from "../src/opencode/native-observations"
import {
  NATIVE_CONSUMED_KEY,
  classifyContextRow,
  classifyDivergence,
  classifySyntheticRow,
  collectFoldablePendingInputs,
  consumedStamp,
  hostNoticeText,
  planDelivery,
  planSeed,
  projectHistory,
} from "../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_FORK_HEADER,
  NATIVE_DELEGATION_KIND_HEADER,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { asPlainRecord } from "../src/protocol/plain-record"
import { stubMeta } from "./support/engine"
import { rootParentage } from "./support/parentage"
import { pluginHostDouble } from "./support/plugin-host"

describe("ACP-V2-58 Unit 1: symmetric fork-notice & host-synthetic classification", () => {
  const FORK_NOTICE_TEXT =
    "<fork-notice>\nThis session was forked from an earlier conversation.\n</fork-notice>"
  const FORK_NOTICE_ROW = {
    id: "msg_fork_notice_ses_a82b70c5",
    type: "synthetic",
    text: FORK_NOTICE_TEXT,
    description: "Fork notice",
    metadata: undefined,
  }
  const LINEAGE_TEXT =
    "<subagent-lineage-index>\n- ses_child_1 [executor] succeeded: implemented patch\n</subagent-lineage-index>"
  const LINEAGE_ROW = {
    id: "msg_lineage_01",
    type: "synthetic",
    text: LINEAGE_TEXT,
    metadata: {
      source: "native-delegation",
      kind: "subagent-lineage-index",
      barrierID: "msg_fork_notice_ses_a82b70c5",
    },
  }
  const DOCTOR_ROW = {
    id: "msg_doctor_01",
    type: "synthetic",
    text: "# ACP Doctor\nAll harnesses reachable.",
    metadata: {
      source: "native-delegation",
      kind: "acp-doctor-report",
    },
  }
  const FUTURE_HOST_SYNTHETIC_ROW = {
    id: "msg_host_future_01",
    type: "synthetic",
    text: "<goal-reminder>\nKeep changes minimal.\n</goal-reminder>",
    metadata: {
      source: "goal-plugin",
      goalId: "g_1",
    },
  }
  const BARE_HOST_SYNTHETIC_ROW = {
    id: "msg_host_bare_01",
    type: "synthetic",
    text: "Host injected context without metadata.",
  }

  test("classifies OpenCode v2.6.6 msg_fork_notice_* and Steward host synthetics as host-context while rejecting unknown/bare/malformed synthetics fail-closed", () => {
    expect(classifySyntheticRow(FORK_NOTICE_ROW)).toBe("host-context")
    expect(
      classifySyntheticRow({
        id: "msg_custom_id",
        text: FORK_NOTICE_TEXT,
        metadata: undefined,
      }),
    ).toBe("host-context")
    expect(classifySyntheticRow(LINEAGE_ROW)).toBe("host-context")
    expect(classifySyntheticRow(DOCTOR_ROW)).toBe("host-context")
    expect(classifySyntheticRow(FUTURE_HOST_SYNTHETIC_ROW)).toBe("unrecognized")
    expect(classifySyntheticRow(BARE_HOST_SYNTHETIC_ROW)).toBe("unrecognized")
    expect(hostNoticeText(FORK_NOTICE_TEXT)).toBe(true)
    expect(hostNoticeText(LINEAGE_TEXT)).toBe(true)
  })

  test("keeps truly corrupt, unknown-source, bare, and malformed synthetic rows strictly unrecognized / invalid", () => {
    expect(classifySyntheticRow({ id: "msg_bad_text", text: 123 })).toBe("unrecognized")
    expect(classifySyntheticRow({ id: "msg_bad_meta", text: "ok", metadata: "not-an-object" })).toBe("unrecognized")
    expect(classifySyntheticRow({ id: "msg_bad_meta_arr", text: "ok", metadata: ["bad"] })).toBe("unrecognized")
    expect(classifySyntheticRow({ id: "msg_bad_subagent", text: "done", metadata: { source: "subagent" } })).toBe(
      "unrecognized",
    )
    expect(
      classifySyntheticRow({
        id: "msg_empty_subagent",
        text: "done",
        metadata: { source: "subagent", childID: "", state: "completed" },
      }),
    ).toBe("unrecognized")
    expect(
      classifySyntheticRow({
        id: "msg_ws_subagent_child",
        text: "done",
        metadata: { source: "subagent", childID: "   ", state: "completed" },
      }),
    ).toBe("unrecognized")
    expect(
      classifySyntheticRow({
        id: "msg_ws_subagent_state",
        text: "done",
        metadata: { source: "subagent", childID: "ses_c", state: "   " },
      }),
    ).toBe("unrecognized")
    expect(classifySyntheticRow({ id: "msg_bad_shell", text: "done", metadata: { source: "shell" } })).toBe(
      "unrecognized",
    )
    expect(
      classifySyntheticRow({
        id: "msg_bad_steward",
        text: "bad",
        metadata: { source: "native-delegation", kind: "unknown-kind" },
      }),
    ).toBe("unrecognized")
    expect(
      classifySyntheticRow({
        id: "msg_nonstring_source",
        text: "bad",
        metadata: { source: 42 },
      }),
    ).toBe("unrecognized")
    expect(
      classifySyntheticRow({
        id: "msg_blank_source",
        text: "bad",
        metadata: { source: "   " },
      }),
    ).toBe("unrecognized")
    expect(
      classifySyntheticRow({
        id: "msg_unknown_source",
        text: "injected",
        metadata: { source: "someone-else", state: "completed" },
      }),
    ).toBe("unrecognized")
    expect(
      classifySyntheticRow({
        id: "msg_bad_instr_with_notice",
        text: "The server restarted.",
        metadata: { notice: "restart", instruction: "malformed" },
      }),
    ).toBe("unrecognized")
    expect(
      classifySyntheticRow({
        id: "msg_bad_instr_with_source",
        text: "# ACP Doctor",
        metadata: { source: "native-delegation", kind: "acp-doctor-report", instruction: { paths: [123] } },
      }),
    ).toBe("unrecognized")

    expect(
      projectHistory([
        { id: "msg_u1", type: "user", text: "hello" },
        { id: "msg_bad", type: "synthetic", text: 123 },
      ]),
    ).toBe("invalid")
    expect(
      projectHistory([
        { id: "msg_u1", type: "user", text: "hello" },
        { id: "msg_bad_meta", type: "synthetic", text: "hi", metadata: 42 },
      ]),
    ).toBe("invalid")
    expect(projectHistory([FUTURE_HOST_SYNTHETIC_ROW])).toBe("invalid")
    expect(projectHistory([BARE_HOST_SYNTHETIC_ROW])).toBe("invalid")
  })

  test("projectHistory, planSeed, planDelivery, classifyDivergence, and collectFoldablePendingInputs handle fork notices and host synthetics symmetrically", () => {
    const infos = [
      { id: "msg_u1", type: "user", text: "inspect repo" },
      { id: "msg_a1", type: "assistant", text: "inspected repo" },
      FORK_NOTICE_ROW,
      LINEAGE_ROW,
      DOCTOR_ROW,
      { id: "msg_u2", type: "user", text: "continue on fork" },
    ]
    const history = projectHistory(infos)
    expect(history).not.toBe("invalid")
    if (history === "invalid") throw new Error("expected valid history")
    expect(history.map((row) => ({ id: row.id, kind: row.kind }))).toEqual([
      { id: "msg_u1", kind: "user" },
      { id: "msg_a1", kind: "assistant" },
      { id: FORK_NOTICE_ROW.id, kind: "host-context" },
      { id: LINEAGE_ROW.id, kind: "host-context" },
      { id: DOCTOR_ROW.id, kind: "host-context" },
      { id: "msg_u2", kind: "user" },
    ])

    // None of the host-context synthetics are classified as deliverable/foldable inputs.
    expect(classifyContextRow(FORK_NOTICE_ROW)).toBe("other")
    expect(classifyContextRow(LINEAGE_ROW)).toBe("other")
    expect(classifyContextRow(DOCTOR_ROW)).toBe("other")
    expect(collectFoldablePendingInputs(infos, new Set(["msg_u1"]))).toEqual([{ id: "msg_u2", text: "continue on fork" }])

    const stamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "inspect repo" },
        { id: "msg_a1", kind: "other", text: "inspected repo" },
        { id: FORK_NOTICE_ROW.id, kind: "other", text: FORK_NOTICE_TEXT },
        { id: LINEAGE_ROW.id, kind: "other", text: LINEAGE_TEXT },
        { id: DOCTOR_ROW.id, kind: "other", text: DOCTOR_ROW.text },
        { id: "msg_u2", kind: "user", text: "continue on fork" },
      ],
      evidence: "verified",
      role: { agent: "build", system: "", updates: [] },
      history,
    })
    const prompt = [
      { role: "user", text: "inspect repo" },
      { role: "assistant", text: "inspected repo" },
      { role: "user", text: FORK_NOTICE_TEXT },
      { role: "user", text: LINEAGE_TEXT },
      { role: "user", text: DOCTOR_ROW.text },
      { role: "user", text: "continue on fork" },
    ]

    const seed = planSeed({ stamp, prompt, priorCursor: [] })
    expect(seed.kind).toBe("deliver")
    if (seed.kind !== "deliver") throw new Error("expected seed deliver")
    expect(seed.text).toContain("<fork-notice>")
    expect(seed.text).toContain("<subagent-lineage-index>")
    expect(seed.text).toContain('"latest":"msg_u2"')

    const divergence = classifyDivergence({ stamp, delivered: ["msg_u1"], caughtUp: new Set() })
    expect(divergence.kind).toBe("classified")
    if (divergence.kind !== "classified") throw new Error("expected classified divergence")
    expect(divergence.rewound).toEqual([])
    expect(divergence.catchUpIds).toEqual([])

    const delivery = planDelivery({ stamp, prompt, delivered: ["msg_u1"] })
    expect(delivery.kind).toBe("deliver")
    if (delivery.kind !== "deliver") throw new Error("expected incremental deliver")
    expect(delivery.consumedInputs).toEqual(["msg_u1", "msg_u2"])
    expect(delivery.text).toContain("continue on fork")
    expect(delivery.text).not.toContain("<fork-notice>")
  })

  test("Pass-1 regression (Fix #5): non-deliverable host-context rows never become deliverable user inputs or defeat idle suppression, and session-hooks syntheticFallback catches msg_fork_notice_* by id", async () => {
    const fsubSession = "ses_fsub0123456789abcdef0123"
    const fsubText = `<background-result kind="subagent" sessionID="${fsubSession}" state="completed">done</background-result>`
    const idleInfos = [
      { id: "msg_u1", type: "user", text: "delegate work" },
      { id: "msg_a1", type: "assistant", text: "delegated" },
      DOCTOR_ROW,
      LINEAGE_ROW,
      FORK_NOTICE_ROW,
      {
        id: "msg_fsub_notice",
        type: "synthetic",
        text: fsubText,
        metadata: { source: "subagent", childID: fsubSession, state: "completed" },
      },
    ]
    const idleHistory = projectHistory(idleInfos)
    expect(idleHistory).not.toBe("invalid")
    if (idleHistory === "invalid") throw new Error("expected valid history")

    // Even when DOCTOR_ROW / LINEAGE_ROW / FORK_NOTICE_ROW are omitted from stamp.rows,
    // their `kind: "host-context"` projection keeps them non-deliverable so trailing
    // foreign-subagent-notice idle suppression holds.
    const idleStamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "delegate work" },
        { id: "msg_fsub_notice", kind: "foreign-notice", text: fsubText },
      ],
      evidence: "verified",
      role: { agent: "build", system: "", updates: [] },
      history: idleHistory,
    })
    const idlePlan = planSeed({
      stamp: idleStamp,
      prompt: [
        { role: "system", text: "" },
        { role: "user", text: "delegate work" },
        { role: "user", text: fsubText },
      ],
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(idlePlan).toEqual({ kind: "idle", reason: "foreign-subagent-notice" })

    // Without any trailing foreign notice or new user input, doctor/lineage/fork notices alone idle as empty-prompt.
    const noticeOnlyHistory = projectHistory([
      { id: "msg_u1", type: "user", text: "first turn" },
      { id: "msg_a1", type: "assistant", text: "done" },
      DOCTOR_ROW,
      LINEAGE_ROW,
      FORK_NOTICE_ROW,
    ])
    expect(noticeOnlyHistory).not.toBe("invalid")
    if (noticeOnlyHistory === "invalid") throw new Error("expected valid history")
    const noticeOnlyPlan = planSeed({
      stamp: consumedStamp({
        rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
        evidence: "verified",
        role: { agent: "build", system: "", updates: [] },
        history: noticeOnlyHistory,
      }),
      prompt: [
        { role: "system", text: "" },
        { role: "user", text: "first turn" },
      ],
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(noticeOnlyPlan).toEqual({ kind: "idle", reason: "empty-prompt" })

    // session-hooks.ts syntheticFallback must classify a `msg_fork_notice_*` row as `"other"` even when
    // its wire text does not use `<fork-notice>` tags and it is absent from `infos` behind a native compaction barrier.
    const host = pluginHostDouble()
    Reflect.set(host.context.session, "context", async () => [
      { id: "msg_cmp_native", type: "compaction", status: "completed", summary: "folded", metadata: { source: "native-delegation", fold: "window" } },
    ])
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: devinProfile,
      spawnEngine: async () => {
        throw new Error("spawnEngine unused")
      },
    })
    try {
      const contextHook = host.sessionHooks.find((hook) => hook.name === "context")?.callback
      expect(typeof contextHook).toBe("function")
      const hookOptions: Record<string, unknown> = {}
      const hookEvent = {
        sessionID: "ses_fork_hook",
        agent: "build",
        model: { providerID: devinProfile.provider, id: Model.ID.make("adaptive") },
        system: ["sys"],
        messages: [
          {
            id: "msg_fork_notice_custom_text",
            role: "user",
            content: [{ type: "text", text: "Forked from parent session." }],
          },
          {
            id: "msg_u_after_fork",
            role: "user",
            content: [{ type: "text", text: "continue" }],
          },
        ],
        options: hookOptions,
      }
      await Promise.resolve(Reflect.apply(contextHook!, undefined, [hookEvent]))
      const stamped = asPlainRecord(hookEvent.options[NATIVE_CONSUMED_KEY])
      const stampedRows = Array.isArray(stamped?.["rows"]) ? stamped["rows"] : []
      const forkStamped = stampedRows.find((entry) => asPlainRecord(entry)?.["id"] === "msg_fork_notice_custom_text")
      expect(asPlainRecord(forkStamped)?.["kind"]).toBe("other")
    } finally {
      for (const d of reg.disposables) await d.dispose()
    }
  })
})

describe("ACP-V2-58 Unit 2: barrier-ID-deduped progressive optional experimental.step", () => {
  const dummySpawn: Parameters<typeof registerHarnessDelegation>[0]["spawnEngine"] = async () => {
    throw new Error("spawnEngine should not be called in registration test")
  }

  test("injects subagent-lineage-index once per unseen completed compaction barrier or msg_fork_notice_* on both first=true and first=false, dedupes across mounts, and never poisons projectHistory", async () => {
    const host = pluginHostDouble()
    const contextBySession = new Map<string, Record<string, unknown>[]>()
    const childrenByParent = new Map<string, Record<string, unknown>[]>()
    const sessionsById = new Map<string, Record<string, unknown>>()

    Reflect.set(host.context.session, "context", async (input: { readonly sessionID: string }) => [
      ...(contextBySession.get(input.sessionID) ?? []),
    ])
    Reflect.set(host.context.session, "list", async (input?: { readonly parentID?: string | null }) =>
      input?.parentID ? [...(childrenByParent.get(input.parentID) ?? [])] : [],
    )
    Reflect.set(host.context.session, "get", async (input: { readonly sessionID: string }) => {
      const row = sessionsById.get(input.sessionID)
      if (row === undefined) throw new Error(`Session not found: ${input.sessionID}`)
      return row
    })

    // Register two harnesses against the same ctx.session (like server.ts does for 5 profiles)
    // to verify shared refcounted registration registers at most ONE experimental.step handler.
    const reg1 = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: devinProfile,
      spawnEngine: dummySpawn,
    })
    const reg2 = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: antigravityProfile,
      spawnEngine: dummySpawn,
    })

    const stepHooks = host.sessionHooks.filter((hook) => hook.name === "experimental.step")
    expect(stepHooks).toHaveLength(1)
    const stepHandler = stepHooks[0]!.callback

    const invokeStep = async (event: {
      readonly sessionID: string
      readonly first: boolean
      readonly messages: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }>
    }): Promise<void> => {
      await Promise.resolve(Reflect.apply(stepHandler, undefined, [event]))
    }

    // 1. No barrier -> injects nothing.
    childrenByParent.set("ses_root", [
      {
        id: "ses_child_a",
        parentID: "ses_root",
        agent: "researcher",
        outcome: "succeeded",
        title: "Mapped ACP protocol seams",
        time: { created: 1000, updated: 2000, idle: 2000 },
      },
    ])
    contextBySession.set("ses_root", [{ id: "msg_u1", type: "user", text: "hello" }])
    const noBarrierMsgs: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }> = []
    await invokeStep({ sessionID: "ses_root", first: true, messages: noBarrierMsgs })
    expect(noBarrierMsgs).toEqual([])

    // 2. Unseen completed compaction barrier on first=false (in-step auto-compaction) -> injects once.
    contextBySession.set("ses_root", [
      { id: "msg_u1", type: "user", text: "hello" },
      { id: "msg_cmp_1", type: "compaction", status: "completed", summary: "compacted summary" },
    ])
    const autoCompactMsgs: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }> = []
    await invokeStep({ sessionID: "ses_root", first: false, messages: autoCompactMsgs })
    expect(autoCompactMsgs).toHaveLength(1)
    expect(autoCompactMsgs[0]!.text).toContain("<subagent-lineage-index>")
    expect(autoCompactMsgs[0]!.text).toContain("ses_child_a")
    expect(autoCompactMsgs[0]!.metadata).toEqual({
      source: "native-delegation",
      kind: "subagent-lineage-index",
      barrierID: "msg_cmp_1",
    })

    // Calling again within the same step (same event.messages) does not duplicate.
    await invokeStep({ sessionID: "ses_root", first: false, messages: autoCompactMsgs })
    expect(autoCompactMsgs).toHaveLength(1)

    // Persisting the injected synthetic row into session.context:
    // (a) never poisons projectHistory(), and (b) suppresses re-injection on subsequent steps.
    const persistedAfterCompact = [
      ...(contextBySession.get("ses_root") ?? []),
      {
        id: "msg_syn_lineage_1",
        type: "synthetic",
        text: autoCompactMsgs[0]!.text,
        metadata: autoCompactMsgs[0]!.metadata,
      },
    ]
    contextBySession.set("ses_root", persistedAfterCompact)
    const projected = projectHistory(persistedAfterCompact)
    expect(projected).not.toBe("invalid")

    const nextStepMsgs: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }> = []
    await invokeStep({ sessionID: "ses_root", first: false, messages: nextStepMsgs })
    expect(nextStepMsgs).toEqual([])

    // 3. New fork notice barrier on first=true (manual /fork) -> injects once with fork barrierID,
    // inheriting direct children from fork.sessionID when the forked session has no children yet.
    sessionsById.set("ses_forked", {
      id: "ses_forked",
      fork: { sessionID: "ses_root" },
    })
    contextBySession.set("ses_forked", [
      { id: "msg_u1", type: "user", text: "hello" },
      {
        id: "msg_fork_notice_ses_forked",
        type: "synthetic",
        text: "<fork-notice>\nForked from ses_root\n</fork-notice>",
        metadata: undefined,
      },
    ])
    const forkStepMsgs: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }> = []
    await invokeStep({ sessionID: "ses_forked", first: true, messages: forkStepMsgs })
    expect(forkStepMsgs).toHaveLength(1)
    expect(forkStepMsgs[0]!.text).toContain("ses_child_a")
    expect(asPlainRecord(forkStepMsgs[0]!.metadata)).toEqual({
      source: "native-delegation",
      kind: "subagent-lineage-index",
      barrierID: "msg_fork_notice_ses_forked",
    })

    for (const d of [...reg1.disposables, ...reg2.disposables]) await d.dispose()
  })

  test("degrades cleanly when experimental.step is unsupported by older host and rethrows real transport errors", async () => {
    const unsupportedHost = pluginHostDouble()
    const baseHook: unknown = Reflect.get(unsupportedHost.context.session, "hook")
    Reflect.set(
      unsupportedHost.context.session,
      "hook",
      async (name: string, callback: unknown, scope?: unknown) => {
        if (name === "experimental.step") {
          const err = new Error("unrecognized hook name: experimental.step")
          Reflect.set(err, "code", "ENOTSUP")
          throw err
        }
        return Reflect.apply(
          typeof baseHook === "function" ? baseHook : async () => ({ dispose: async () => {} }),
          unsupportedHost.context.session,
          [name, callback, scope],
        )
      },
    )
    const journalEntries: Record<string, unknown>[] = []
    const reg = await registerHarnessDelegation({
      ctx: unsupportedHost.context,
      pluginId: "test-plugin",
      profile: devinProfile,
      spawnEngine: dummySpawn,
      bridgeJournal: (entry) => journalEntries.push(entry),
    })
    expect(reg.provider).toBe(devinProfile.provider)
    expect(journalEntries.some((entry) => entry["event"] === "optional-hook-absent" && entry["hook"] === "session.experimental.step")).toBe(true)
    for (const d of reg.disposables) await d.dispose()

    const transportHost = pluginHostDouble()
    const baseTransportHook: unknown = Reflect.get(transportHost.context.session, "hook")
    Reflect.set(
      transportHost.context.session,
      "hook",
      async (name: string, callback: unknown, scope?: unknown) => {
        if (name === "experimental.step") {
          const err = new Error("connect ECONNREFUSED 127.0.0.1:4321")
          Reflect.set(err, "code", "ECONNREFUSED")
          throw err
        }
        return Reflect.apply(
          typeof baseTransportHook === "function" ? baseTransportHook : async () => ({ dispose: async () => {} }),
          transportHost.context.session,
          [name, callback, scope],
        )
      },
    )
    await expect(
      registerHarnessDelegation({
        ctx: transportHost.context,
        pluginId: "test-plugin",
        profile: devinProfile,
        spawnEngine: dummySpawn,
      }),
    ).rejects.toThrow("ECONNREFUSED")
  })

  test("Pass-1 regressions (Fix #9): skips duplicate injection when compaction barrier already carries subagent-lineage-index or metadata.subagentLineage, caches unsupported hosts in a WeakSet across 5 sequential mounts, and redacts error.message", async () => {
    const host = pluginHostDouble()
    const contextBySession = new Map<string, Record<string, unknown>[]>()
    Reflect.set(host.context.session, "context", async (input: { readonly sessionID: string }) => [
      ...(contextBySession.get(input.sessionID) ?? []),
    ])
    Reflect.set(host.context.session, "list", async () => [
      {
        id: "ses_child_dup",
        parentID: "ses_root_dup",
        agent: "executor",
        outcome: "succeeded",
        title: "Already indexed",
        time: { created: 1000, updated: 2000, idle: 2000 },
      },
    ])
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: devinProfile,
      spawnEngine: dummySpawn,
    })
    const stepHandler = host.sessionHooks.find((hook) => hook.name === "experimental.step")!.callback
    try {
      // 1a. Compaction summary already contains <subagent-lineage-index> -> skip duplicate injection.
      contextBySession.set("ses_root_dup", [
        {
          id: "msg_cmp_inline",
          type: "compaction",
          status: "completed",
          summary: "Summary\n\n<subagent-lineage-index>\n- ses_child_dup\n</subagent-lineage-index>",
        },
      ])
      const msgs1: Array<{ text: string }> = []
      await Promise.resolve(Reflect.apply(stepHandler, undefined, [{ sessionID: "ses_root_dup", first: false, messages: msgs1 }]))
      expect(msgs1).toEqual([])

      // 1b. Compaction metadata already carries subagentLineage -> skip duplicate injection.
      contextBySession.set("ses_root_dup", [
        {
          id: "msg_cmp_meta",
          type: "compaction",
          status: "completed",
          summary: "Summary without inline block",
          metadata: { source: "native-delegation", subagentLineage: { totalDirectChildren: 1, omittedCount: 0 } },
        },
      ])
      const msgs2: Array<{ text: string }> = []
      await Promise.resolve(Reflect.apply(stepHandler, undefined, [{ sessionID: "ses_root_dup", first: false, messages: msgs2 }]))
      expect(msgs2).toEqual([])
    } finally {
      for (const d of reg.disposables) await d.dispose()
    }

    // 2. Five sequential mounts on an unsupported host probe experimental.step ONCE and redact secrets/home in error.message.
    const prevHome = process.env.HOME
    process.env.HOME = "/custom/steward-secret-home"
    const secret = ["sk", "proj", "stephooksecret0123456789abcdef"].join("-")
    try {
      const unsupported = pluginHostDouble()
      const baseHook: unknown = Reflect.get(unsupported.context.session, "hook")
      let stepProbes = 0
      Reflect.set(
        unsupported.context.session,
        "hook",
        async (name: string, callback: unknown, scope?: unknown) => {
          if (name === "experimental.step") {
            stepProbes += 1
            const err = new Error(
              `unrecognized hook experimental.step at /custom/steward-secret-home/cfg with token=${secret} ${"x".repeat(300)}`,
            )
            Reflect.set(err, "code", "ENOTSUP")
            throw err
          }
          return Reflect.apply(
            typeof baseHook === "function" ? baseHook : async () => ({ dispose: async () => {} }),
            unsupported.context.session,
            [name, callback, scope],
          )
        },
      )
      const journals: Record<string, unknown>[] = []
      const disposables: Array<{ dispose(): Promise<void> }> = []
      try {
        for (const profile of RUNTIME_PROFILES) {
          const r = await registerHarnessDelegation({
            ctx: unsupported.context,
            pluginId: "test-plugin",
            profile,
            spawnEngine: dummySpawn,
            bridgeJournal: (entry) => journals.push(entry),
          })
          disposables.push(...r.disposables)
        }
      } finally {
        for (const d of disposables) await d.dispose()
      }
      expect(stepProbes).toBe(1)
      const absentRows = journals.filter((entry) => entry["event"] === "optional-hook-absent")
      expect(absentRows).toHaveLength(1)
      const loggedMsg = String(absentRows[0]?.["message"] ?? "")
      expect(loggedMsg.length).toBeLessThanOrEqual(240)
      expect(loggedMsg).not.toContain(secret)
      expect(loggedMsg).not.toContain("/custom/steward-secret-home")
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })
})

const tempDirs: string[] = []
const openDrivers: NativeDelegationDriver[] = []
const openClients: Acp[] = []

afterEach(async () => {
  for (const driver of openDrivers.splice(0)) await driver.close()
  for (const client of openClients.splice(0)) await client.close().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const collectParts = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  return parts
}

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe("ACP-V2-58 Unit 3: advertised ACP session/fork & abort-safe interrupted usage settlement", () => {
  test("Acp.forkSession sends JSON-RPC session/fork over stdio with signal support and parses returned sessionId", async () => {
    const dir = makeTempDir("acp-v2-58-fork-wire-")
    const scriptPath = join(dir, "fake-fork-peer.ts")
    writeFileSync(
      scriptPath,
      [
        'import { createInterface } from "node:readline"',
        "const rl = createInterface({ input: process.stdin })",
        "const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + '\\n')",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        '  if (msg.method === "initialize") {',
        "    send({",
        '      jsonrpc: "2.0",',
        "      id: msg.id,",
        "      result: {",
        "        protocolVersion: 1,",
        '        agentInfo: { name: "fake-fork", version: "1.0.0" },',
        "        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },",
        "      },",
        "    })",
        "    return",
        "  }",
        '  if (msg.method === "session/fork") {',
        '    if (msg.params?.sessionId === "slow-fork") return',
        "    send({",
        '      jsonrpc: "2.0",',
        "      id: msg.id,",
        "      result: {",
        '        sessionId: `${msg.params.sessionId}_forked_1`,',
        "        modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits', name: 'Accept Edits' }] },",
        "      },",
        "    })",
        "  }",
        "})",
      ].join("\n"),
    )
    const client = await Acp.spawn({
      argv: [process.execPath, scriptPath],
      cwd: dir,
      autoApprove: true,
      dialect: devinProfile.dialect,
    })
    openClients.push(client)
    expect(asPlainRecord(client.initialized?.agentCapabilities?.sessionCapabilities)?.["fork"]).toEqual({})

    const forked = await client.forkSession("parent_sid_1", dir, [], { trace: "fork-test" })
    expect(forked.sessionId).toBe("parent_sid_1_forked_1")

    const abortController = new AbortController()
    const slowPromise = client.forkSession("slow-fork", dir, [], undefined, abortController.signal)
    abortController.abort(new Error("cancelled fork"))
    await expect(slowPromise).rejects.toThrow()
  })

  const buildMockEngineHarness = (opts: {
    readonly initialized: InitializeResult
    readonly forkBehavior?: "distinct" | "collide" | "error" | "transient-error"
    readonly publishedContextLimits?: Readonly<Record<string, number>>
    readonly onPrompt?: (args: {
      readonly sessionId: string
      readonly content: string | PromptContent[]
      readonly signal?: AbortSignal
      readonly events: AcpEvents
      readonly cancelSignal: () => Promise<void>
    }) => Promise<PromptOutcome>
  }) => {
    const dir = makeTempDir("acp-v2-58-driver-")
    const records = new Map<string, unknown>()
    const journalEntries: Record<string, unknown>[] = []
    const rpcCalls: { readonly method: string; readonly sessionId?: string; readonly content?: string }[] = []
    let newSeq = 0
    let forkSeq = 0

    const store: NativeDelegationStore = {
      get: async (key) => records.get(key),
      set: async (key, value) => {
        records.set(key, value)
      },
      remove: async (key) => {
        records.delete(key)
      },
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: store,
      sessionParentage: rootParentage,
      bridgeJournal: (entry) => journalEntries.push(entry),
      spawnEngine: async () => {
        throw new Error("openSession should handle engine creation")
      },
      openSession: async (launchInput) => {
        const cancelWaiters = new Map<string, () => void>()
        let alive = true
        const baseConfig = [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "accept-edits",
            options: [{ value: "accept-edits", name: "Accept Edits" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "adaptive",
            options: [{ value: "adaptive", name: "Adaptive" }],
          },
        ]
        const engine = {
          get alive() {
            return alive
          },
          initialized: opts.initialized,
          newSession: async (
            _cwd: string,
            _mcp?: ReadonlyArray<McpServerEntry>,
            _meta?: AcpJsonObject,
          ): Promise<NewSessionResult> => {
            const sid = `foreign_new_${++newSeq}`
            rpcCalls.push({ method: "session/new", sessionId: sid })
            return {
              sessionId: sid,
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
              configOptions: baseConfig,
            }
          },
          forkSession: async (
            parentSessionId: string,
            _cwd: string,
            _mcp?: ReadonlyArray<McpServerEntry>,
            _meta?: AcpJsonObject,
          ): Promise<NewSessionResult> => {
            rpcCalls.push({ method: "session/fork", sessionId: parentSessionId })
            if (opts.forkBehavior === "error") {
              throw new AcpError(-32601, "Method not found: session/fork", undefined, "session/fork", devinProfile.dialect)
            }
            if (opts.forkBehavior === "transient-error") {
              throw new AcpError(-32099, "fork backend rejected", undefined, "session/fork", devinProfile.dialect)
            }
            const sid =
              opts.forkBehavior === "collide" ? parentSessionId : `${parentSessionId}_fork_${++forkSeq}`
            return {
              sessionId: sid,
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
              configOptions: baseConfig,
            }
          },
          loadSession: async (sessionId: string) => {
            rpcCalls.push({ method: "session/load", sessionId })
            return {
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
              configOptions: baseConfig,
            }
          },
          prompt: async (
            sessionId: string,
            content: string | PromptContent[],
            signal?: AbortSignal,
          ): Promise<PromptOutcome> => {
            const text = typeof content === "string" ? content : JSON.stringify(content)
            rpcCalls.push({ method: "session/prompt", sessionId, content: text })
            if (opts.onPrompt !== undefined) {
              return opts.onPrompt({
                sessionId,
                content,
                signal,
                events: launchInput.events,
                cancelSignal: () =>
                  new Promise<void>((resolve) => {
                    cancelWaiters.set(sessionId, resolve)
                  }),
              })
            }
            const chunk: SessionUpdate = {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `reply:${sessionId}` },
            }
            launchInput.events.onUpdate?.(sessionId, chunk, stubMeta("devin", chunk))
            return { stopReason: "end_turn", text: `reply:${sessionId}`, thoughts: "" }
          },
          cancel: async (sessionId: string) => {
            rpcCalls.push({ method: "session/cancel", sessionId })
            cancelWaiters.get(sessionId)?.()
            cancelWaiters.delete(sessionId)
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({ configOptions: baseConfig }),
          close: async () => {
            alive = false
          },
        }
        return wrapV1HarnessEngine("devin", engine)
      },
    })
    openDrivers.push(driver)

    const runTurn = async (params: {
      readonly sessionID: string
      readonly forkParent?: string
      readonly abortSignal?: AbortSignal
      readonly rows: readonly { readonly id: string; readonly kind: "user" | "other"; readonly text: string }[]
      readonly history?: readonly { readonly id: string; readonly kind: "user" | "assistant" | "host-context"; readonly text: string }[]
      readonly prompt: LanguageModelV3CallOptions["prompt"]
    }): Promise<LanguageModelV3StreamPart[]> => {
      const stamp = consumedStamp({
        rows: params.rows,
        evidence: "verified",
        role: { agent: "build", system: "", updates: [] },
        ...(params.history === undefined ? {} : { history: params.history }),
      })
      const call: LanguageModelV3CallOptions = {
        headers: {
          "x-opencode-session-id": params.sessionID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          ...(params.forkParent === undefined ? {} : { [NATIVE_DELEGATION_FORK_HEADER]: params.forkParent }),
        },
        prompt: params.prompt,
        providerOptions: {
          [devinProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)),
          },
        },
        ...(params.abortSignal === undefined ? {} : { abortSignal: params.abortSignal }),
      }
      const res = await driver.doStream(call)
      return collectParts(res.stream)
    }

    return { driver, records, journalEntries, rpcCalls, runTurn }
  }

  test("host /fork invokes ACP session/fork when advertised, binds distinct sessionId, refuses colliding IDs, and falls back to session/new when unadvertised or errored", async () => {
    const forkNoticeText = "<fork-notice>\nForked from ses_parent\n</fork-notice>"

    // 1. Advertised fork -> invokes session/fork, binds distinct ID, avoids session/new for forked child.
    const advertised = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      },
      forkBehavior: "distinct",
    })
    await advertised.runTurn({
      sessionID: "ses_parent",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    const forkParts = await advertised.runTurn({
      sessionID: "ses_fork_ok",
      forkParent: "ses_parent",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_ok", kind: "other", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork branch work" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_ok", kind: "user", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork branch work" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "fork branch work" }] },
      ],
    })
    expect(forkParts.some((p) => p.type === "error")).toBe(false)
    expect(advertised.rpcCalls.filter((c) => c.method === "session/fork")).toEqual([
      { method: "session/fork", sessionId: "foreign_new_1" },
    ])
    expect(advertised.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(1)
    const forkedRead = readSessionBindingDocument(advertised.records.get("root-bindings/ses_fork_ok"))
    expect(forkedRead.kind).toBe("ok")
    if (forkedRead.kind !== "ok") throw new Error("expected forked binding")
    expect(forkedRead.binding.foreignSessionID).toBe("foreign_new_1_fork_1")
    expect(advertised.journalEntries.some((e) => e["event"] === "session-forked")).toBe(true)

    // 2. Colliding sessionId returned by session/fork -> fail-closed error, ZERO fallback to session/new.
    const colliding = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, session: { fork: {} } },
      },
      forkBehavior: "collide",
    })
    await colliding.runTurn({
      sessionID: "ses_parent",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    const collideParts = await colliding.runTurn({
      sessionID: "ses_fork_collide",
      forkParent: "ses_parent",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_collide", kind: "other", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork collide" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_collide", kind: "user", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork collide" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "fork collide" }] },
      ],
    })
    const collideError = collideParts.find((p) => p.type === "error")
    expect(collideError).toBeDefined()
    expect(colliding.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(1)
    expect(colliding.records.get("root-bindings/ses_fork_collide")).toBeUndefined()

    // 3. session/fork errors -> falls back cleanly to session/new + protected-tail seed preserving <fork-notice>.
    const errored = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      },
      forkBehavior: "error",
    })
    await errored.runTurn({
      sessionID: "ses_parent",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    const fallbackParts = await errored.runTurn({
      sessionID: "ses_fork_fallback",
      forkParent: "ses_parent",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_fallback", kind: "other", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork fallback" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_fallback", kind: "user", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork fallback" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "fork fallback" }] },
      ],
    })
    expect(fallbackParts.some((p) => p.type === "error")).toBe(false)
    expect(errored.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(1)
    expect(errored.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)
    expect(errored.journalEntries.some((e) => e["event"] === "fork-fallback")).toBe(true)
    const fallbackPrompt = errored.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.content ?? ""
    expect(fallbackPrompt).toContain("<fork-notice>")

    // 4. Unadvertised fork -> never invokes session/fork, uses session/new + protected-tail seed.
    const unadvertised = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
      forkBehavior: "distinct",
    })
    await unadvertised.runTurn({
      sessionID: "ses_parent",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    const unadvParts = await unadvertised.runTurn({
      sessionID: "ses_fork_unadv",
      forkParent: "ses_parent",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_unadv", kind: "other", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork unadvertised" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_unadv", kind: "user", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork unadvertised" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "fork unadvertised" }] },
      ],
    })
    expect(unadvParts.some((p) => p.type === "error")).toBe(false)
    expect(unadvertised.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)
    expect(unadvertised.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)

    // 5. Rewound fork (parent consumed msg_u1 + msg_u2, fork only carries msg_u1) -> skips session/fork, falls back to session/new.
    const rewound = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      },
      forkBehavior: "distinct",
    })
    await rewound.runTurn({
      sessionID: "ses_parent",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    await rewound.runTurn({
      sessionID: "ses_parent",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_u2", kind: "user", text: "second turn" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_u2", kind: "user", text: "second turn" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: "second turn" }] },
      ],
    })
    const rewoundForkParts = await rewound.runTurn({
      sessionID: "ses_fork_rewound",
      forkParent: "ses_parent",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_rewound", kind: "other", text: forkNoticeText },
        { id: "msg_u3", kind: "user", text: "alt branch from turn 1" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_rewound", kind: "user", text: forkNoticeText },
        { id: "msg_u3", kind: "user", text: "alt branch from turn 1" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "alt branch from turn 1" }] },
      ],
    })
    expect(rewoundForkParts.some((p) => p.type === "error")).toBe(false)
    expect(rewound.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)
    expect(rewound.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)
  })

  test("local signal.aborted records observed usage to turn-usage journal WITHOUT emitting finish, while non-aborted stopReason=cancelled preserves usage in finish", async () => {
    // Path A: Local AbortController aborts mid-turn after usage_update arrives -> NO finish part, durable turn-usage journal written.
    const abortController = new AbortController()
    let usageSent!: () => void
    const usageArrived = new Promise<void>((resolve) => {
      usageSent = resolve
    })
    const localAbortHarness = buildMockEngineHarness({
      initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      onPrompt: async ({ sessionId, events, cancelSignal }) => {
        queueMicrotask(() => {
          const usageUpdate: SessionUpdate = {
            sessionUpdate: "usage_update",
            used: 45_000,
            size: 1_000_000,
          }
          events.onUpdate?.(sessionId, usageUpdate, {
            ...stubMeta("devin", usageUpdate),
            inputTokens: 12_000,
            cachedReadTokens: 33_000,
            outputTokens: 800,
          })
          const chunk: SessionUpdate = {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial before Esc" },
          }
          events.onUpdate?.(sessionId, chunk, stubMeta("devin", chunk))
          usageSent()
        })
        await cancelSignal()
        return { stopReason: "cancelled", text: "partial before Esc", thoughts: "" }
      },
    })
    const abortTurnPromise = localAbortHarness.runTurn({
      sessionID: "ses_abort_usage",
      abortSignal: abortController.signal,
      rows: [{ id: "msg_u1", kind: "user", text: "long run" }],
      history: [{ id: "msg_u1", kind: "user", text: "long run" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "long run" }] }],
    })
    await usageArrived
    abortController.abort(new Error("user pressed Esc"))
    const abortParts = await abortTurnPromise
    for (let i = 0; i < 40 && !localAbortHarness.journalEntries.some((e) => e["event"] === "turn-usage"); i++) {
      await Bun.sleep(5)
    }
    expect(abortParts.some((part) => part.type === "finish")).toBe(false)
    const abortUsageEntry = localAbortHarness.journalEntries.find((e) => e["event"] === "turn-usage")
    expect(abortUsageEntry).toBeDefined()
    expect(abortUsageEntry?.["interrupted"]).toBe(true)
    expect(abortUsageEntry?.["aborted"]).toBe(true)
    const abortUsage = asPlainRecord(abortUsageEntry?.["usage"])
    expect(asPlainRecord(abortUsage?.["inputTokens"])?.["total"]).toBe(45_000)
    expect(asPlainRecord(abortUsage?.["outputTokens"])?.["total"]).toBe(800)

    // Path B: Non-locally-aborted cancel (preemptTurn) after usage_update -> emits finish with raw:"cancelled" and observed usage.
    let preemptUsageSent!: () => void
    const preemptUsageArrived = new Promise<void>((resolve) => {
      preemptUsageSent = resolve
    })
    const preemptHarness = buildMockEngineHarness({
      initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      onPrompt: async ({ sessionId, events, cancelSignal }) => {
        const usageUpdate: SessionUpdate = {
          sessionUpdate: "usage_update",
          used: 30_000,
          size: 1_000_000,
        }
        events.onUpdate?.(sessionId, usageUpdate, {
          ...stubMeta("devin", usageUpdate),
          inputTokens: 10_000,
          cachedReadTokens: 20_000,
          outputTokens: 500,
        })
        preemptUsageSent()
        await cancelSignal()
        return { stopReason: "cancelled", text: "", thoughts: "" }
      },
    })
    const preemptTurnPromise = preemptHarness.runTurn({
      sessionID: "ses_preempt_usage",
      rows: [{ id: "msg_u1", kind: "user", text: "run work" }],
      history: [{ id: "msg_u1", kind: "user", text: "run work" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "run work" }] }],
    })
    await preemptUsageArrived
    await preemptHarness.driver.preemptTurn?.("ses_preempt_usage")
    const preemptParts = await preemptTurnPromise
    const finishPart = preemptParts.find((part) => part.type === "finish")
    expect(finishPart).toBeDefined()
    if (finishPart?.type !== "finish") throw new Error("expected finish part")
    expect(finishPart.finishReason).toEqual({ unified: "error", raw: "cancelled" })
    expect(finishPart.usage.inputTokens.total).toBe(30_000)
    expect(finishPart.usage.outputTokens.total).toBe(500)
  })

  test("Pass-1 regression (Fix #6): session/fork enforces source readiness & unverified-history fail-closed gates, inherits cancelled dispositions across Turn 2, maps AcpError.operation='new', and falls back instantly without retry ambiguity", async () => {
    const forkNoticeText = "<fork-notice>\nForked from ses_parent\n</fork-notice>"

    // 1. AcpError maps method "session/fork" -> operation "new".
    const forkErr = new AcpError(-32099, "fork rejected", undefined, "session/fork", devinProfile.dialect)
    expect(forkErr.operation).toBe("new")

    // 2. Non-terminal session/fork error falls back INSTANTLY (< 500ms) with ZERO retry ambiguity journal entries.
    const transient = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      },
      forkBehavior: "transient-error",
    })
    await transient.runTurn({
      sessionID: "ses_parent",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    const t0 = Date.now()
    const transientParts = await transient.runTurn({
      sessionID: "ses_fork_transient",
      forkParent: "ses_parent",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_transient", kind: "other", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork work" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_transient", kind: "host-context", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork work" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "fork work" }] },
      ],
    })
    const elapsedMs = Date.now() - t0
    expect(transientParts.some((p) => p.type === "error")).toBe(false)
    expect(elapsedMs).toBeLessThan(500)
    expect(transient.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(1)
    expect(transient.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)
    expect(transient.journalEntries.some((e) => e["event"] === "fork-fallback")).toBe(true)
    expect(transient.journalEntries.some((e) => e["event"] === "retry-ambiguous" || e["reason"] === "ambiguous")).toBe(false)

    // 3. Ineligible source bindings (creationAdmission:"pending", phase:"sent"/foreignAck:null, mismatched childSessionID, or missing history) skip session/fork.
    const gated = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      },
      forkBehavior: "distinct",
    })
    await gated.runTurn({
      sessionID: "ses_parent_ready",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    const readyDoc = asPlainRecord(gated.records.get("root-bindings/ses_parent_ready"))!
    gated.records.set("root-bindings/ses_parent_pending", { ...readyDoc, childSessionID: "ses_parent_pending", creationAdmission: "pending" })
    gated.records.set("root-bindings/ses_parent_sent", { ...readyDoc, childSessionID: "ses_parent_sent", phase: "sent", foreignAck: null })
    gated.records.set("root-bindings/ses_parent_wrong_owner", { ...readyDoc, childSessionID: "ses_someone_else" })

    for (const [childID, parentID, omitHistory] of [
      ["ses_fork_from_pending", "ses_parent_pending", false],
      ["ses_fork_from_sent", "ses_parent_sent", false],
      ["ses_fork_from_wrong_owner", "ses_parent_wrong_owner", false],
      ["ses_fork_no_history", "ses_parent_ready", true],
    ] as const) {
      const parts = await gated.runTurn({
        sessionID: childID,
        forkParent: parentID,
        rows: [
          { id: "msg_u1", kind: "user", text: "first turn" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
          { id: `msg_fork_notice_${childID}`, kind: "other", text: forkNoticeText },
          { id: "msg_u2", kind: "user", text: "work" },
        ],
        ...(omitHistory
          ? {}
          : {
              history: [
                { id: "msg_u1", kind: "user", text: "first turn" },
                { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
                { id: `msg_fork_notice_${childID}`, kind: "host-context", text: forkNoticeText },
                { id: "msg_u2", kind: "user", text: "work" },
              ],
            }),
        prompt: [
          { role: "user", content: [{ type: "text", text: "first turn" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
          { role: "user", content: [{ type: "text", text: forkNoticeText }] },
          { role: "user", content: [{ type: "text", text: "work" }] },
        ],
      })
      expect(parts.some((p) => p.type === "error")).toBe(false)
    }
    expect(gated.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)

    // 4. Forked session inherits parent's cancelled inputDispositions so Turn 2 never pauses with `rewound`.
    const withCancelled = buildMockEngineHarness({
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      },
      forkBehavior: "distinct",
    })
    await withCancelled.runTurn({
      sessionID: "ses_parent_cancel",
      rows: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      history: [{ id: "msg_u1", kind: "user", text: "first turn" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
    })
    const parentDoc = asPlainRecord(withCancelled.records.get("root-bindings/ses_parent_cancel"))!
    withCancelled.records.set("root-bindings/ses_parent_cancel", {
      ...parentDoc,
      consumedInputs: ["msg_u1", "msg_cancelled_parent"],
      inputDispositions: { msg_cancelled_parent: "cancelled" },
    })
    const forkTurn1 = await withCancelled.runTurn({
      sessionID: "ses_fork_inherit_cancel",
      forkParent: "ses_parent_cancel",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_inherit_cancel", kind: "other", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork turn 1" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_inherit_cancel", kind: "host-context", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork turn 1" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "fork turn 1" }] },
      ],
    })
    expect(forkTurn1.some((p) => p.type === "error")).toBe(false)
    expect(withCancelled.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(1)

    const forkTurn2 = await withCancelled.runTurn({
      sessionID: "ses_fork_inherit_cancel",
      forkParent: "ses_parent_cancel",
      rows: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "other", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_inherit_cancel", kind: "other", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork turn 1" },
        { id: "msg_a2", kind: "other", text: "reply:foreign_new_1_fork_1" },
        { id: "msg_u3", kind: "user", text: "fork turn 2" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "first turn" },
        { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1" },
        { id: "msg_fork_notice_ses_fork_inherit_cancel", kind: "host-context", text: forkNoticeText },
        { id: "msg_u2", kind: "user", text: "fork turn 1" },
        { id: "msg_a2", kind: "assistant", text: "reply:foreign_new_1_fork_1" },
        { id: "msg_u3", kind: "user", text: "fork turn 2" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "first turn" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1" }] },
        { role: "user", content: [{ type: "text", text: forkNoticeText }] },
        { role: "user", content: [{ type: "text", text: "fork turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1_fork_1" }] },
        { role: "user", content: [{ type: "text", text: "fork turn 2" }] },
      ],
    })
    expect(forkTurn2.find((p) => p.type === "error")).toBeUndefined()
    expect(forkTurn2.some((p) => p.type === "finish")).toBe(true)
  })

  test("Pass-1 regression (Fix #7 runtime): used-only usage_update triggers turn-usage journaling on local abort, and PromptResponse.usage exceeding known publishedContextLimits without prior usage_update omits prompt occupancy", async () => {
    // Part A: used-only usage_update (empty token meta) + local abort -> turn-usage journal written!
    const abortController = new AbortController()
    let usedOnlySent!: () => void
    const usedOnlyArrived = new Promise<void>((resolve) => {
      usedOnlySent = resolve
    })
    const usedOnlyAbort = buildMockEngineHarness({
      initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      onPrompt: async ({ sessionId, events, cancelSignal }) => {
        queueMicrotask(() => {
          const update: SessionUpdate = { sessionUpdate: "usage_update", used: 91_000, size: 1_000_000 }
          events.onUpdate?.(sessionId, update, stubMeta("devin", update))
          usedOnlySent()
        })
        await cancelSignal()
        return { stopReason: "cancelled", text: "", thoughts: "" }
      },
    })
    const abortPromise = usedOnlyAbort.runTurn({
      sessionID: "ses_used_only_abort",
      abortSignal: abortController.signal,
      rows: [{ id: "msg_u1", kind: "user", text: "start" }],
      history: [{ id: "msg_u1", kind: "user", text: "start" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }],
    })
    await usedOnlyArrived
    abortController.abort(new Error("user pressed Esc"))
    const abortParts = await abortPromise
    for (let i = 0; i < 40 && !usedOnlyAbort.journalEntries.some((e) => e["event"] === "turn-usage"); i++) {
      await Bun.sleep(5)
    }
    expect(abortParts.some((p) => p.type === "finish")).toBe(false)
    const usageRow = usedOnlyAbort.journalEntries.find((e) => e["event"] === "turn-usage")
    expect(usageRow).toBeDefined()
    expect(asPlainRecord(asPlainRecord(usageRow?.["usage"])?.["inputTokens"])?.["total"]).toBe(91_000)

    // Part B: Turn 1 learns context limit (200_000) via usage_update.size; Turn 2 receives ZERO usage_update
    // frames and only PromptResponse.usage with cumulative cachedReadTokens=1_800_000 -> omits prompt occupancy.
    let turnIndex = 0
    const settlementLimitHarness = buildMockEngineHarness({
      initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      onPrompt: async ({ sessionId, events }) => {
        turnIndex += 1
        if (turnIndex === 1) {
          const update: SessionUpdate = { sessionUpdate: "usage_update", used: 12_000, size: 200_000 }
          events.onUpdate?.(sessionId, update, stubMeta("devin", update))
          return { stopReason: "end_turn", text: "ok1", thoughts: "" }
        }
        return {
          stopReason: "end_turn",
          text: "ok2",
          thoughts: "",
          usage: {
            inputTokens: 40_000,
            cachedReadTokens: 1_800_000,
            outputTokens: 1_200,
          },
        }
      },
    })
    await settlementLimitHarness.runTurn({
      sessionID: "ses_known_limit",
      rows: [{ id: "msg_u1", kind: "user", text: "learn limit" }],
      history: [{ id: "msg_u1", kind: "user", text: "learn limit" }],
      prompt: [{ role: "user", content: [{ type: "text", text: "learn limit" }] }],
    })
    // Wait briefly for debounced USAGE_DEBOUNCE_MS (25ms) recordUsageBound flush to populate publishedContextLimits.
    await new Promise((resolve) => setTimeout(resolve, 60))
    const turn2Parts = await settlementLimitHarness.runTurn({
      sessionID: "ses_known_limit",
      rows: [
        { id: "msg_u1", kind: "user", text: "learn limit" },
        { id: "msg_a1", kind: "other", text: "ok1" },
        { id: "msg_u2", kind: "user", text: "overflow settlement" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "learn limit" },
        { id: "msg_a1", kind: "assistant", text: "ok1" },
        { id: "msg_u2", kind: "user", text: "overflow settlement" },
      ],
      prompt: [
        { role: "user", content: [{ type: "text", text: "learn limit" }] },
        { role: "assistant", content: [{ type: "text", text: "ok1" }] },
        { role: "user", content: [{ type: "text", text: "overflow settlement" }] },
      ],
    })
    const finish2 = turn2Parts.find((p) => p.type === "finish")
    expect(finish2).toBeDefined()
    if (finish2?.type !== "finish") throw new Error("expected finish part on turn 2")
    expect(finish2.usage.inputTokens.total).toBeUndefined()
    expect(asPlainRecord(asPlainRecord(finish2.usage.raw)?.["cumulativeUsage"])).toEqual({
      inputTokens: 40_000,
      cachedReadTokens: 1_800_000,
      outputTokens: 1_200,
    })
  })
})

describe("ACP-V2-58 Unit 4: readable cross-provider tool replay", () => {
  test("replaces stripped providerExecuted pairs with one bounded secret-scrubbed [Prior tool activity: ...] text block with zero empty turns and strict idempotency", () => {
    const secretToken = ["sk", "proj", "fixture0123456789abcdef012345"].join("-")
    const foreignSid = "foreign_secret_sid_999"
    const event: Parameters<typeof sanitizeContextReplay>[0] = {
      model: {
        providerID: Provider.ID.make("opencode-go"),
        id: Model.ID.make("deepseek-v4.1-flash"),
        variant: Model.VariantID.make("max"),
      },
      messages: [
        {
          id: "msg_u1",
          role: "user",
          content: [{ type: "text", text: "switch to deepseek and finish" }],
        },
        {
          id: "msg_tool_only",
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc_read",
              name: "read",
              input: { path: "src/app.ts" },
              providerExecuted: true,
              providerMetadata: { antigravity: { foreignSessionID: foreignSid } },
            },
            {
              type: "tool-result",
              id: "tc_read",
              name: "read",
              result: { type: "text", value: "export const ok = true" },
              providerExecuted: true,
              providerMetadata: { antigravity: { foreignSessionID: foreignSid } },
            },
            {
              type: "tool-call",
              id: "tc_shell",
              name: "shell",
              input: { command: `curl -H "Authorization: Bearer ${secretToken}" https://api.example.com/v1?api_key=supersecret123` },
              providerExecuted: true,
              providerMetadata: { antigravity: { foreignSessionID: foreignSid } },
            },
            {
              type: "tool-result",
              id: "tc_shell",
              name: "shell",
              result: { type: "text", value: `status 200 token=${secretToken}` },
              providerExecuted: true,
              providerMetadata: { antigravity: { foreignSessionID: foreignSid } },
            },
          ],
        },
        {
          id: "msg_mixed",
          role: "assistant",
          content: [
            { type: "text", text: "Checked the build." },
            {
              type: "tool-call",
              id: "tc_edit",
              name: "edit",
              input: { path: "src/index.ts", oldString: "a", newString: "b" },
              providerExecuted: true,
              providerMetadata: { antigravity: { foreignSessionID: foreignSid } },
            },
            {
              type: "tool-result",
              id: "tc_edit",
              name: "edit",
              result: { type: "text", value: "Edited src/index.ts" },
              providerExecuted: true,
              providerMetadata: { antigravity: { foreignSessionID: foreignSid } },
            },
          ],
        },
      ],
    }

    sanitizeContextReplay(event)

    // Tool-only assistant turn survives as a concise plain-text summary (no empty turn, no raw tool parts).
    expect(event.messages).toHaveLength(3)
    const toolOnlyMsg = event.messages[1]!
    expect(toolOnlyMsg.id).toBe("msg_tool_only")
    expect(toolOnlyMsg.content.map((p) => p.type)).toEqual(["text"])
    const toolOnlyText = toolOnlyMsg.content[0]?.type === "text" ? toolOnlyMsg.content[0].text : ""
    expect(toolOnlyText.startsWith("[Prior tool activity:")).toBe(true)
    expect(toolOnlyText.endsWith("]")).toBe(true)
    expect(toolOnlyText).toContain("read")
    expect(toolOnlyText).toContain("src/app.ts")
    expect(toolOnlyText).toContain("shell")
    expect(toolOnlyText).not.toContain(secretToken)
    expect(toolOnlyText).not.toContain("supersecret123")
    expect(toolOnlyText).not.toContain(foreignSid)

    // Mixed assistant turn keeps original text + one concise summary block.
    const mixedMsg = event.messages[2]!
    expect(mixedMsg.content.map((p) => p.type)).toEqual(["text", "text"])
    expect(mixedMsg.content[0]?.type === "text" ? mixedMsg.content[0].text : "").toBe("Checked the build.")
    const mixedSummary = mixedMsg.content[1]?.type === "text" ? mixedMsg.content[1].text : ""
    expect(mixedSummary).toContain("[Prior tool activity:")
    expect(mixedSummary).toContain("edit")
    expect(mixedSummary).toContain("src/index.ts")
    expect(mixedSummary).not.toContain(foreignSid)

    // Strictly idempotent across repeated passes.
    const snapshot = JSON.stringify(event.messages)
    sanitizeContextReplay(event)
    sanitizeContextReplay(event)
    expect(JSON.stringify(event.messages)).toBe(snapshot)

    // Capped at <= 2,000 chars even with dozens of verbose tool pairs.
    type AssistantPart = Extract<
      Parameters<typeof sanitizeContextReplay>[0]["messages"][number],
      { readonly role: "assistant" }
    >["content"][number]
    const manyParts: AssistantPart[] = []
    for (let i = 0; i < 30; i += 1) {
      manyParts.push(
        {
          type: "tool-call",
          id: `tc_bulk_${i}`,
          name: "read",
          input: { path: `src/module_${i}/long_filename_for_cap_check.ts` },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          id: `tc_bulk_${i}`,
          name: "read",
          result: { type: "text", value: "line ".repeat(80) },
          providerExecuted: true,
        },
      )
    }
    const largeEvent: Parameters<typeof sanitizeContextReplay>[0] = {
      model: { providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-6.2-sol") },
      messages: [{ id: "msg_bulk", role: "assistant", content: manyParts }],
    }
    sanitizeContextReplay(largeEvent)
    expect(largeEvent.messages).toHaveLength(1)
    const bulkText = largeEvent.messages[0]!.content[0]?.type === "text" ? largeEvent.messages[0]!.content[0].text : ""
    expect(bulkText.startsWith("[Prior tool activity:")).toBe(true)
    expect(bulkText.endsWith("]")).toBe(true)
    expect(bulkText.length).toBeLessThanOrEqual(2_000)
  })

  test("Pass-1 regression (Fix #2): scrubs JSON-quoted secrets (apiKey/token/password/accessToken/refreshToken/clientSecret) and custom HOME paths in tool inputs and JSON/error results", () => {
    const prevHome = process.env.HOME
    process.env.HOME = "/srv/custom-user-home"
    try {
      const fakeApiKey = ["raw", "api", "key", "val"].join("-")
      const fakeTok = ["raw", "tok", "val"].join("-")
      const fakePwd = ["raw", "pwd", "val"].join("-")
      const fakeAccess = ["raw", "access", "val"].join("-")
      const fakeRefresh = ["raw", "refresh", "val"].join("-")
      const fakeClientSecret = ["raw", "client", "secret", "val"].join("-")
      const fakeErrKey = ["err", "secret", "val"].join("-")
      const event: Parameters<typeof sanitizeContextReplay>[0] = {
        model: { providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-6.2-sol") },
        messages: [
          {
            id: "msg_json_secrets",
            role: "assistant",
            content: [
              {
                type: "tool-call",
                id: "tc_json_1",
                name: "mcp_auth",
                input: {
                  apiKey: fakeApiKey,
                  token: fakeTok,
                  password: fakePwd,
                  workspace: "/srv/custom-user-home/project",
                },
                providerExecuted: true,
                providerMetadata: { antigravity: {} },
              },
              {
                type: "tool-result",
                id: "tc_json_1",
                name: "mcp_auth",
                result: {
                  type: "json",
                  value: {
                    accessToken: fakeAccess,
                    refreshToken: fakeRefresh,
                    clientSecret: fakeClientSecret,
                    home: "/srv/custom-user-home/.config",
                  },
                },
                providerExecuted: true,
                providerMetadata: { antigravity: {} },
              },
              {
                type: "tool-call",
                id: "tc_err_1",
                name: "mcp_err",
                input: { endpoint: "/srv/custom-user-home/sock" },
                providerExecuted: true,
                providerMetadata: { antigravity: {} },
              },
              {
                type: "tool-result",
                id: "tc_err_1",
                name: "mcp_err",
                result: {
                  type: "error",
                  value: { apiKey: fakeErrKey, path: "/srv/custom-user-home/err.log" },
                },
                providerExecuted: true,
                providerMetadata: { antigravity: {} },
              },
            ],
          },
        ],
      }
      sanitizeContextReplay(event)
      const part = event.messages[0]?.content[0]
      const text = part !== undefined && part.type === "text" ? part.text : ""
      expect(text).toContain("[Prior tool activity:")
      expect(text).toContain("<REDACTED>")
      expect(text).toContain("<HOME>")
      for (const leaked of [
        fakeApiKey,
        fakeTok,
        fakePwd,
        fakeAccess,
        fakeRefresh,
        fakeClientSecret,
        fakeErrKey,
        "/srv/custom-user-home",
      ]) {
        expect(text).not.toContain(leaked)
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })
})

describe("ACP-V2-58 Unit 5: observation fidelity, clean prelude & subagent anti-duplication", () => {
  test("completed edit, write, patch, and single/multi-hunk observation cards with empty terminal output synthesize non-empty factual state.content", () => {
    const observations = createNativeObservations({
      identity: { childSessionID: "ses_obs_1", foreignSessionID: "foreign_obs_1", turn: 1 },
      profile: antigravityProfile,
    })
    const emitted: LanguageModelV3StreamPart[] = []
    const feed = (raw: Record<string, unknown>) => {
      const parsed = foreignToolUpdate(raw, stubMeta("antigravity", raw))
      if (parsed === undefined) throw new Error("expected valid foreignToolUpdate")
      const effect = observations.observe(parsed)
      if (effect.kind === "accepted") emitted.push(...effect.parts)
    }

    // 1. Native edit with empty terminal update
    feed({
      sessionUpdate: "tool_call",
      toolCallId: "obs_edit_1",
      kind: "edit",
      status: "pending",
      name: "replace_file_content",
      rawInput: { TargetFile: "/repo/src/app.ts" },
      content: [{ type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1\n", newText: "const a = 2\n" }],
    })
    feed({ sessionUpdate: "tool_call_update", toolCallId: "obs_edit_1", status: "completed" })

    // 2. Native write with empty terminal update
    feed({
      sessionUpdate: "tool_call",
      toolCallId: "obs_write_1",
      kind: "edit",
      status: "pending",
      name: "write_to_file",
      rawInput: { TargetFile: "/repo/src/new.ts", CodeContent: "export const created = true\n" },
    })
    feed({ sessionUpdate: "tool_call_update", toolCallId: "obs_write_1", status: "completed" })

    // 3. Single-diff observation card whose terminal tool_call_update carries empty content: []
    feed({
      sessionUpdate: "tool_call",
      toolCallId: "obs_single_diff_1",
      kind: "edit",
      status: "pending",
      name: "custom_patch_tool",
      rawInput: { path: "/repo/src/card.ts" },
    })
    feed({
      sessionUpdate: "tool_call_update",
      toolCallId: "obs_single_diff_1",
      status: "in_progress",
      content: [{ type: "diff", path: "/repo/src/card.ts", oldText: "before\n", newText: "after\n" }],
    })
    feed({ sessionUpdate: "tool_call_update", toolCallId: "obs_single_diff_1", status: "completed", content: [] })

    // 4. Multi-hunk edit promoted to observation card whose terminal update carries empty content: []
    feed({
      sessionUpdate: "tool_call",
      toolCallId: "obs_multi_hunk_1",
      kind: "edit",
      status: "pending",
      name: "multi_replace_file_content",
      rawInput: { TargetFile: "/repo/src/multi.ts" },
      content: [
        { type: "diff", path: "/repo/src/multi.ts", oldText: "line1\n", newText: "LINE1\n" },
        { type: "diff", path: "/repo/src/multi.ts", oldText: "line9\n", newText: "LINE9\n" },
      ],
    })
    feed({ sessionUpdate: "tool_call_update", toolCallId: "obs_multi_hunk_1", status: "completed", content: [] })

    const resultsById = new Map<string, string>()
    for (const part of emitted) {
      if (part.type === "tool-result") {
        const resRec = asPlainRecord(part.result)
        resultsById.set(part.toolCallId, typeof resRec?.["value"] === "string" ? resRec["value"] : "")
      }
    }

    expect(resultsById.get("obs_edit_1")).toContain("Edited /repo/src/app.ts")
    expect(resultsById.get("obs_write_1")).toContain("Wrote /repo/src/new.ts")
    const singleDiffVal = resultsById.get("obs_single_diff_1") ?? ""
    expect(singleDiffVal).toContain("--- a//repo/src/card.ts")
    expect(singleDiffVal).toContain("-before")
    expect(singleDiffVal).toContain("+after")
    const multiHunkVal = resultsById.get("obs_multi_hunk_1") ?? ""
    expect(multiHunkVal).toContain("--- a//repo/src/multi.ts")
    expect(multiHunkVal).toContain("-line1")
    expect(multiHunkVal).toContain("+LINE1")
    expect(multiHunkVal).toContain("-line9")
    expect(multiHunkVal).toContain("+LINE9")
  })

  test("exact-match root turns omit routine [model]/[effort] text banners by default (logging turn-prelude + response-metadata), while HMOC_VERBOSE_PRELUDE=1 and substitutions/misconfirmations surface inline", async () => {
    const dir = makeTempDir("acp-v2-58-prelude-")
    const makeDriver = (configCatalog: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly category: string
      readonly type: string
      readonly currentValue: string
      readonly options: readonly { readonly value: string; readonly name: string }[]
    }>, creationPolicy?: { readonly model?: string; readonly thinking?: string }) => {
      const records = new Map<string, unknown>()
      const journalEntries: Record<string, unknown>[] = []
      const store: NativeDelegationStore = {
        get: async (key) => records.get(key),
        set: async (key, value) => { records.set(key, value) },
        remove: async (key) => { records.delete(key) },
      }
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: store,
        sessionParentage: rootParentage,
        ...(creationPolicy === undefined ? {} : { creationPolicy }),
        bridgeJournal: (entry) => journalEntries.push(entry),
        spawnEngine: async () => { throw new Error("openSession expected") },
        openSession: async (launchInput) => {
          let alive = true
          let seq = 0
          return wrapV1HarnessEngine("devin", {
            get alive() { return alive },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            newSession: async () => ({
              sessionId: `pre_${++seq}`,
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
              configOptions: [...configCatalog],
            }),
            loadSession: async () => ({
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
              configOptions: [...configCatalog],
            }),
            prompt: async (sid) => {
              const chunk: SessionUpdate = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "clean answer" } }
              launchInput.events.onUpdate?.(sid, chunk, stubMeta("devin", chunk))
              return { stopReason: "end_turn", text: "clean answer", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async (_sid, configId, value) => ({
              configOptions: configCatalog.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt)),
            }),
            close: async () => { alive = false },
          })
        },
      })
      openDrivers.push(driver)
      return { driver, journalEntries }
    }

    const catalog = [
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }] },
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "adaptive", options: [{ value: "adaptive", name: "Adaptive" }] },
      { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] },
    ]
    const stamp = consumedStamp({
      rows: [{ id: "msg_p1", kind: "user", text: "hi" }],
      evidence: "verified",
      role: { agent: "build", system: "", updates: [] },
      history: [{ id: "msg_p1", kind: "user", text: "hi" }],
    })
    const runOnce = async (driver: NativeDelegationDriver, sessionID: string) => {
      const res = await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)) } },
      })
      return collectParts(res.stream)
    }

    const prevVerbose = process.env.HMOC_VERBOSE_PRELUDE
    delete process.env.HMOC_VERBOSE_PRELUDE
    try {
      const quiet = makeDriver(catalog, { model: "adaptive", thinking: "high" })
      const quietParts = await runOnce(quiet.driver, "ses_prelude_quiet")
      const quietText = quietParts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
      expect(quietText).not.toContain("[model]")
      expect(quietText).not.toContain("[effort]")
      expect(quietText).toContain("clean answer")
      expect(quietParts.some((p) => p.type === "response-metadata" && p.modelId === "adaptive")).toBe(true)
      expect(quiet.journalEntries.some((e) => e["event"] === "turn-prelude")).toBe(true)

      process.env.HMOC_VERBOSE_PRELUDE = "1"
      const verbose = makeDriver(catalog, { model: "adaptive", thinking: "high" })
      const verboseParts = await runOnce(verbose.driver, "ses_prelude_verbose")
      const verboseText = verboseParts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
      expect(verboseText).toContain("[model] selection requested")
      expect(verboseText).toContain("[effort] thinking effort")
    } finally {
      if (prevVerbose === undefined) delete process.env.HMOC_VERBOSE_PRELUDE
      else process.env.HMOC_VERBOSE_PRELUDE = prevVerbose
    }
  })

  test("deduplicates large held subagent tool output against child session replay and prevents duplicate multi-block terminal replay", async () => {
    // Vector 1: held parent subagent tool result compacts large (>200 KB) output into a stub referencing ses_fsub*
    const observations = createNativeObservations({
      identity: { childSessionID: "ses_parent_dup", foreignSessionID: "foreign_parent_dup", turn: 1 },
      profile: antigravityProfile,
    })
    const spawnCall = foreignToolUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "sub_call_big",
        name: "invoke_subagent",
        status: "pending",
        rawInput: { role: "Deep research", prompt: "Audit codebase" },
      },
      stubMeta("antigravity", {}),
    )
    const spawnAck = foreignToolUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "sub_call_big",
        status: "completed",
      },
      stubMeta("antigravity", {}),
    )
    expect(spawnCall).toBeDefined()
    expect(spawnAck).toBeDefined()
    observations.observe(spawnCall!, true)
    observations.observe(spawnAck!, true)

    const hugeOutput = `${"Finding line with full analysis details.\n".repeat(6_000)}`
    expect(hugeOutput.length).toBeGreaterThan(200_000)
    const childId = "ses_fsub0123456789abcdef0123"
    const heldParts = observations.settleHeldParts("sub_call_big", {
      state: "completed",
      output: hugeOutput,
      childSessionIDs: [childId],
    })
    const heldPart = heldParts.find((part) => part.type === "tool-result")
    expect(heldPart).toBeDefined()
    const heldValue = typeof asPlainRecord(heldPart?.result)?.["value"] === "string"
      ? String(asPlainRecord(heldPart?.result)?.["value"])
      : ""
    expect(heldValue.length).toBeLessThanOrEqual(600)
    expect(heldValue).toContain(childId)
    expect(heldValue).toContain("Finding line with full analysis details.")

    // Vector 2: ForeignSubagentReplayChannel never duplicates already-streamed multi-block text at terminal settle
    const channel = createForeignSubagentReplayChannel({
      childSessionID: childId,
      foreignSessionID: "foreign_parent_dup",
      toolCallId: "sub_call_big",
      promptId: "p_1",
      profile: antigravityProfile,
    })
    channel.pushText("Section A findings.", "text", "delta")
    const innerRead = foreignToolUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "inner_1",
        name: "view_file",
        kind: "read",
        status: "completed",
        rawInput: { AbsolutePath: "/repo/a.ts" },
      },
      stubMeta("antigravity", {}),
    )
    if (innerRead !== undefined) channel.pushTool(innerRead)
    channel.pushText("Section B conclusion.", "text", "delta")
    channel.settle({ kind: "completed", summary: "Section A findings.\n\nSection B conclusion." })

    const ac = new AbortController()
    const replayParts = await collectParts(channel.attach(ac.signal, { onDrained: () => {} }))
    const replayText = replayParts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
    expect(replayText.split("Section A findings.").length - 1).toBe(1)
    expect(replayText.split("Section B conclusion.").length - 1).toBe(1)
  })
})
