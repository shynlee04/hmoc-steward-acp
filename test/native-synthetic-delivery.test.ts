import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JSONObject, JSONValue, LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../index"
import { devinProfile } from "../src/harness-profile"
import {
  FOLDED_INPUT_ID,
  NATIVE_CONSUMED_KEY,
  asRecord,
  classifyContextRow,
  classifyDivergence,
  consumedStamp,
  parsePendingInputs,
  planDelivery,
  planSeed,
  projectHistory,
  readConsumedStamp,
  resumeMarkerRows,
  roleMarkerDigest,
} from "../src/opencode/native-inputs"
import { foreignChildDigest, foreignChildPromptID } from "../src/opencode/native-subagent-children"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { fakeEngineSpawn } from "./support/engine"
import { splitDelivery } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const CHILD = "ses_child0000000000000000001"
const FSUB_SESSION = "ses_fsub0123456789abcdef0123"
const FSUB_DONE_ID = "msg_fsub0123456789abcdef_done"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const tempWireLog = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nsyn-"))
  dirs.push(dir)
  return join(dir, "wire.ndjson")
}

const promptTexts = (path: string): string[] => {
  let raw = ""
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return []
  }
  const texts: string[] = []
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue
    const frame = asRecord(JSON.parse(line))
    if (frame?.["direction"] !== "in") continue
    const msg = asRecord(frame["msg"])
    if (msg?.["method"] !== "session/prompt") continue
    const params = asRecord(msg["params"])
    const prompt = params?.["prompt"]
    if (!Array.isArray(prompt)) continue
    for (const part of prompt) {
      const entry = asRecord(part)
      if (entry?.["type"] === "text" && typeof entry["text"] === "string") {
        texts.push(entry["text"])
      }
    }
  }
  return texts
}

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const makeDriver = (
  storage: NativeDelegationStore,
  log: string,
  journal: Record<string, unknown>[],
): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    cwd: process.cwd(),
    storage,
    sessionParentage: verifiedChildParentage(),
    bridgeJournal: (entry) => journal.push(entry),
    spawnEngine: fakeEngineSpawn({
      env: { FAKE_ACP_LOG: log, FAKE_ACP_NATIVE_POLICY: "1", FAKE_ACP_INITIAL_MODE: "accept-edits" },
    }),
  })
  cleanups.push(() => driver.close().catch(() => {}))
  return driver
}

const makeHostHarness = async (input: {
  readonly stored?: Record<string, unknown>
  readonly listing: Record<string, unknown>[]
}) => {
  const storage = hostStorage()
  for (const [key, value] of Object.entries(input.stored ?? {})) {
    storage.map.set(key, value)
  }
  const dir = mkdtempSync(join(tmpdir(), "nsyn-host-"))
  dirs.push(dir)
  const host = pluginHostDouble({ storage, directory: dir })
  const listing = input.listing
  Reflect.set(host.context.session, "context", async () => listing)
  const cleanup = await plugin.setup(host.context)
  cleanups.push(async () => {
    await cleanup?.()
  })

  const fireContext = async (event: {
    readonly sessionID?: string
    readonly agent?: string
    readonly messages: readonly { readonly id?: string; readonly role: string; readonly content: readonly { readonly type: string; readonly text: string }[] }[]
  }): Promise<JSONObject> => {
    const options: JSONObject = {}
    const hook = host.sessionHooks.find((entry) => {
      if (entry.name !== "context" || entry.options === undefined || entry.options === null || typeof entry.options !== "object") {
        return false
      }
      return Reflect.get(entry.options, "providerID") === "devin"
    })
    expect(hook).toBeDefined()
    await hook!.callback({
      sessionID: event.sessionID ?? CHILD,
      agent: event.agent ?? "devin-delegate",
      model: { providerID: "devin", id: "nd-delegate" },
      system: [],
      messages: event.messages,
      options,
    })
    return options
  }

  const fireCompaction = async (sessionID = CHILD) => {
    const event: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      kind: string
      system: unknown[]
      messages: unknown[]
      options: Record<string, unknown>
      tools: Record<string, unknown>
      result?: { summary: string; metadata?: Record<string, unknown> }
    } = {
      sessionID,
      agent: "devin-delegate",
      model: { providerID: "devin", id: "nd-delegate" },
      kind: "compaction",
      system: [],
      messages: [],
      options: {},
      tools: {},
      result: undefined,
    }
    const hook = host.sessionHooks.find((entry) => {
      if (entry.name !== "compaction" || entry.options === undefined || entry.options === null || typeof entry.options !== "object") {
        return false
      }
      return Reflect.get(entry.options, "providerID") === "devin"
    })
    expect(hook).toBeDefined()
    await hook!.callback(event)
    return event
  }

  return { host, storage, listing, fireContext, fireCompaction }
}

const wireMsg = (id: string, role: "user" | "assistant", text: string) => ({
  id,
  role,
  content: [{ type: "text", text }],
})

const lmMsg = (role: "user" | "assistant", text: string): LanguageModelV3Message => ({
  role,
  content: [{ type: "text", text }],
})

const callHeaders = (sessionID = CHILD): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
})

const stampFromOptions = (options: JSONObject): Record<string, unknown> => {
  const record = asRecord(options[NATIVE_CONSUMED_KEY])
  if (record === undefined) {
    throw new Error("expected nd-consumed stamp in options")
  }
  return record
}

const asJsonValue = (value: unknown): JSONValue => JSON.parse(JSON.stringify(value))

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("UAT-3 native background synthetic delivery & UAT-1 foreign-notice wake isolation", () => {
  test("1. native @reviewer-2 <background-result kind=\"subagent\"> delivers once to bound foreign harness and returns duplicate on replay", async () => {
    const log = tempWireLog()
    const journal: Record<string, unknown>[] = []
    const bgText = '<background-result kind="subagent" sessionID="ses_rev2" agent="reviewer-2" state="completed">\nAll checks passed.\n</background-result>'
    const listing: Record<string, unknown>[] = [
      { id: "msg_u1", type: "user", text: "delegate review to @reviewer-2" },
    ]
    const { storage, fireContext } = await makeHostHarness({ listing })
    const driver = makeDriver(storage, log, journal)

    const turn1Opts = await fireContext({ messages: [wireMsg("msg_u1", "user", "delegate review to @reviewer-2")] })
    const turn1Call: LanguageModelV3CallOptions = {
      headers: callHeaders(),
      prompt: [lmMsg("user", "delegate review to @reviewer-2")],
      providerOptions: { devin: turn1Opts },
    }
    const turn1Parts = await collectStream((await driver.doStream(turn1Call)).stream)
    expect(turn1Parts.at(-1)?.type).toBe("finish")
    expect(promptTexts(log)).toHaveLength(1)

    listing.push(
      { id: "msg_a1", type: "assistant", text: "Started reviewer-2." },
      {
        id: "msg_bg1",
        type: "synthetic",
        text: bgText,
        metadata: { source: "subagent", childID: "ses_rev2", agent: "reviewer-2", state: "completed" },
      },
    )
    const turn2Opts = await fireContext({
      messages: [
        wireMsg("msg_u1", "user", "delegate review to @reviewer-2"),
        wireMsg("msg_a1", "assistant", "Started reviewer-2."),
        wireMsg("msg_bg1", "user", bgText),
      ],
    })
    const stampRead = readConsumedStamp(turn2Opts[NATIVE_CONSUMED_KEY])
    expect(stampRead.kind).toBe("ok")
    if (stampRead.kind !== "ok") return
    expect(stampRead.stamp.rows.find((row) => row.id === "msg_bg1")?.kind).toBe("synthetic")

    const turn2Call: LanguageModelV3CallOptions = {
      headers: callHeaders(),
      prompt: [
        lmMsg("user", "delegate review to @reviewer-2"),
        lmMsg("assistant", "Started reviewer-2."),
        lmMsg("user", bgText),
      ],
      providerOptions: { devin: turn2Opts },
    }
    const turn2Parts = await collectStream((await driver.doStream(turn2Call)).stream)
    expect(turn2Parts.at(-1)?.type).toBe("finish")
    const sent = promptTexts(log)
    expect(sent).toHaveLength(2)
    expect(splitDelivery(sent[1]!).body.pending).toEqual([
      { id: "msg_bg1", kind: "synthetic", text: bgText },
    ])
    expect(splitDelivery(sent[1]!).body.latest).toBe("msg_bg1")

    const replayParts = await collectStream((await driver.doStream(turn2Call)).stream)
    expect(promptTexts(log)).toHaveLength(2)
    const finish = replayParts.find((part) => part.type === "finish")
    expect(finish?.type === "finish" ? finish.finishReason.raw : undefined).toBe("duplicate")
  })

  test("2. shell, codemode, generate_image, and generate_video synthetics project as user in history and deliver as synthetic", async () => {
    const sources = [
      { id: "msg_sh1", source: "shell", text: "<background-result kind=\"shell\">ok</background-result>" },
      { id: "msg_cm1", source: "codemode", text: "<background-result kind=\"codemode\">42</background-result>" },
      { id: "msg_gi1", source: "generate_image", text: "<background-result kind=\"generate_image\">img.png</background-result>" },
      { id: "msg_gv1", source: "generate_video", text: "<background-result kind=\"generate_video\">vid.mp4</background-result>" },
    ] as const

    const listing: Record<string, unknown>[] = [
      { id: "msg_u1", type: "user", text: "run background tools" },
      { id: "msg_a1", type: "assistant", text: "Running." },
      ...sources.map((item) => ({
        id: item.id,
        type: "synthetic",
        text: item.text,
        metadata: { source: item.source, state: "completed" },
      })),
    ]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "run background tools" },
      { id: "msg_a1", kind: "assistant", text: "Running." },
      ...sources.map((item) => ({ id: item.id, kind: "user" as const, text: item.text })),
    ])

    const { fireContext } = await makeHostHarness({ listing })
    const opts = await fireContext({
      messages: [
        wireMsg("msg_u1", "user", "run background tools"),
        wireMsg("msg_a1", "assistant", "Running."),
        ...sources.map((item) => wireMsg(item.id, "user", item.text)),
      ],
    })
    const stampRead = readConsumedStamp(opts[NATIVE_CONSUMED_KEY])
    expect(stampRead.kind).toBe("ok")
    if (stampRead.kind !== "ok") return

    for (const item of sources) {
      expect(stampRead.stamp.rows.find((row) => row.id === item.id)?.kind).toBe("synthetic")
    }

    const plan = planDelivery({
      stamp: stampRead.stamp,
      prompt: [
        { role: "user", text: "run background tools" },
        { role: "assistant", text: "Running." },
        ...sources.map((item) => ({ role: "user", text: item.text })),
      ],
      delivered: ["msg_u1"],
      roleDelivery: { agent: "devin-delegate", digest: roleMarkerDigest(stampRead.stamp.role) },
    })
    expect(plan.kind).toBe("deliver")
    if (plan.kind !== "deliver") return
    expect(splitDelivery(plan.text).body.pending).toEqual(
      sources.map((item) => ({ id: item.id, kind: "synthetic", text: item.text })),
    )
    expect(plan.consumedInputs).toEqual(["msg_u1", ...sources.map((item) => item.id)])
  })

  test("3. foreign-subagent notices classify as foreign-notice, wake with silentNoopStream() (0 finish/error/text), journal idle, and never mark queued user rows answered", async () => {
    const log = tempWireLog()
    const journal: Record<string, unknown>[] = []
    const variants: ReadonlyArray<{
      readonly label: string
      readonly row: Record<string, unknown>
    }> = [
      {
        label: "OpenCode SubagentReport for ses_fsub...",
        row: {
          id: "msg_subreport1",
          type: "synthetic",
          text: `<background-result kind="subagent" sessionID="${FSUB_SESSION}" state="completed">nested done</background-result>`,
          metadata: { source: "subagent", childID: FSUB_SESSION, agent: "antigravity-delegate", state: "completed" },
        },
      },
      {
        label: "foreign completion ID msg_fsub..._done",
        row: {
          id: FSUB_DONE_ID,
          type: "synthetic",
          text: "<subagent state=\"completed\">done</subagent>",
          metadata: { source: "subagent", childID: "ses_other", state: "completed" },
        },
      },
      {
        label: "foreignSubagent boolean marker",
        row: {
          id: "msg_fbool1",
          type: "synthetic",
          text: "foreign bool notice",
          metadata: { foreignSubagent: true },
        },
      },
      {
        label: "foreignSubagent object marker",
        row: {
          id: "msg_fobj1",
          type: "synthetic",
          text: "foreign obj notice",
          metadata: { foreignSubagent: { childID: FSUB_SESSION } },
        },
      },
      {
        label: "native-delegation foreign-subagent carrier",
        row: {
          id: "msg_fnat1",
          type: "synthetic",
          text: "foreign native notice",
          metadata: { source: "native-delegation", kind: "foreign-subagent" },
        },
      },
    ]

    expect(
      classifyContextRow({
        id: "msg_sub_fsub",
        type: "synthetic",
        text: "nested done",
        metadata: { source: "subagent", childID: FSUB_SESSION, state: "completed" },
      }),
    ).toBe("foreign-notice")
    expect(
      classifyContextRow({
        id: "msg_sub_native",
        type: "synthetic",
        text: "native done",
        metadata: { source: "subagent", childID: "ses_rev2", state: "completed" },
      }),
    ).toBe("synthetic")
    expect(
      classifyContextRow({
        id: FSUB_DONE_ID,
        type: "synthetic",
        text: "done",
        metadata: { source: "subagent", childID: "ses_other", state: "completed" },
      }),
    ).toBe("foreign-notice")
    expect(FOLDED_INPUT_ID.test(foreignChildPromptID(foreignChildDigest("ses_parent", "foreign-1", "call-1")))).toBe(true)

    for (const variant of variants) {
      const text = String(variant.row["text"])
      const id = String(variant.row["id"])
      expect(projectHistory([variant.row])).toEqual([
        { id, kind: "foreign-subagent", text },
      ])
    }

    const reportText = `<background-result kind="subagent" sessionID="${FSUB_SESSION}" state="completed">nested done</background-result>`
    const listing: Record<string, unknown>[] = [
      { id: "msg_u1", type: "user", text: "run nested subagent" },
    ]
    const { storage, fireContext } = await makeHostHarness({ listing })
    const driver = makeDriver(storage, log, journal)

    const turn1Opts = await fireContext({ messages: [wireMsg("msg_u1", "user", "run nested subagent")] })
    const turn1Parts = await collectStream(
      (
        await driver.doStream({
          headers: callHeaders(),
          prompt: [lmMsg("user", "run nested subagent")],
          providerOptions: { devin: turn1Opts },
        })
      ).stream,
    )
    expect(turn1Parts.at(-1)?.type).toBe("finish")
    expect(promptTexts(log)).toHaveLength(1)

    listing.push(
      { id: "msg_a1", type: "assistant", text: "Delegated." },
      {
        id: "msg_fsub_report",
        type: "synthetic",
        text: reportText,
        metadata: { source: "subagent", childID: FSUB_SESSION, agent: "antigravity-delegate", state: "completed" },
      },
    )
    const wakeOpts = await fireContext({
      messages: [
        wireMsg("msg_u1", "user", "run nested subagent"),
        wireMsg("msg_a1", "assistant", "Delegated."),
        wireMsg("msg_fsub_report", "user", reportText),
      ],
    })
    const wakeStamp = readConsumedStamp(wakeOpts[NATIVE_CONSUMED_KEY])
    expect(wakeStamp.kind).toBe("ok")
    if (wakeStamp.kind !== "ok") return
    expect(wakeStamp.stamp.rows.find((row) => row.id === "msg_fsub_report")?.kind).toBe("foreign-notice")

    const wakeParts = await collectStream(
      (
        await driver.doStream({
          headers: callHeaders(),
          prompt: [
            lmMsg("user", "run nested subagent"),
            lmMsg("assistant", "Delegated."),
            lmMsg("user", reportText),
          ],
          providerOptions: { devin: wakeOpts },
        })
      ).stream,
    )
    expect(wakeParts).toEqual([{ type: "stream-start", warnings: [] }])
    expect(promptTexts(log)).toHaveLength(1)
    expect(journal).toContainEqual({
      t: "bridge",
      event: "idle",
      reason: "foreign-subagent-notice",
      session: CHILD,
    })

    const queuedStamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "first" },
        { id: "msg_u2", kind: "user", text: "queued user prompt" },
        { id: "msg_fsub_report", kind: "foreign-notice", text: reportText },
      ],
      role: { agent: "devin-delegate", system: "", updates: [] },
      history: [
        { id: "msg_u1", kind: "user", text: "first" },
        { id: "msg_a1", kind: "assistant", text: "done" },
        { id: "msg_u2", kind: "user", text: "queued user prompt" },
        { id: "msg_fsub_report", kind: "foreign-subagent", text: reportText },
      ],
    })
    expect(classifyDivergence({ stamp: queuedStamp, delivered: ["msg_u1"], caughtUp: new Set() })).toEqual({
      kind: "classified",
      catchUp: [],
      catchUpIds: [],
      rewound: [],
    })
  })

  test("4. mixed turn with ses_fsub... notice and native @reviewer-2 synthetic delivers ONLY @reviewer-2", async () => {
    const log = tempWireLog()
    const journal: Record<string, unknown>[] = []
    const fsubText = `<background-result kind="subagent" sessionID="${FSUB_SESSION}" state="completed">foreign done</background-result>`
    const nativeText = '<background-result kind="subagent" sessionID="ses_rev2" agent="reviewer-2" state="completed">native review done</background-result>'

    const listing: Record<string, unknown>[] = [
      { id: "msg_u1", type: "user", text: "kick off both" },
    ]
    const { storage, fireContext } = await makeHostHarness({ listing })
    const driver = makeDriver(storage, log, journal)

    const turn1Opts = await fireContext({ messages: [wireMsg("msg_u1", "user", "kick off both")] })
    await collectStream(
      (
        await driver.doStream({
          headers: callHeaders(),
          prompt: [lmMsg("user", "kick off both")],
          providerOptions: { devin: turn1Opts },
        })
      ).stream,
    )
    expect(promptTexts(log)).toHaveLength(1)

    listing.push(
      { id: "msg_a1", type: "assistant", text: "Spawned both." },
      {
        id: "msg_fsub_notice",
        type: "synthetic",
        text: fsubText,
        metadata: { source: "subagent", childID: FSUB_SESSION, agent: "antigravity-delegate", state: "completed" },
      },
      {
        id: "msg_rev2_notice",
        type: "synthetic",
        text: nativeText,
        metadata: { source: "subagent", childID: "ses_rev2", agent: "reviewer-2", state: "completed" },
      },
    )
    const turn2Opts = await fireContext({
      messages: [
        wireMsg("msg_u1", "user", "kick off both"),
        wireMsg("msg_a1", "assistant", "Spawned both."),
        wireMsg("msg_fsub_notice", "user", fsubText),
        wireMsg("msg_rev2_notice", "user", nativeText),
      ],
    })
    const turn2Parts = await collectStream(
      (
        await driver.doStream({
          headers: callHeaders(),
          prompt: [
            lmMsg("user", "kick off both"),
            lmMsg("assistant", "Spawned both."),
            lmMsg("user", fsubText),
            lmMsg("user", nativeText),
          ],
          providerOptions: { devin: turn2Opts },
        })
      ).stream,
    )
    expect(turn2Parts.at(-1)?.type).toBe("finish")
    const sent = promptTexts(log)
    expect(sent).toHaveLength(2)
    expect(splitDelivery(sent[1]!).body.pending).toEqual([
      { id: "msg_rev2_notice", kind: "synthetic", text: nativeText },
    ])
    const binding = storage.map.get(`bindings/${CHILD}`)
    expect(binding).toMatchObject({ consumedInputs: ["msg_u1", "msg_rev2_notice"] })
  })

  test("5. <native-resume> inside synthetic/foreign-notice is ignored, and unrecognized synthetic remains invalid in history and non-deliverable", async () => {
    const resumeText = '<native-resume>{"pause":"p1","choice":"accept-live"}</native-resume>'
    expect(
      resumeMarkerRows(
        [
          { id: "msg_syn", kind: "synthetic", text: resumeText },
          { id: "msg_fn", kind: "foreign-notice", text: resumeText },
          { id: "msg_usr", kind: "user", text: resumeText },
        ],
        new Set(),
      ).map((entry) => entry.row.id),
    ).toEqual(["msg_usr"])

    const unknownRows: readonly Record<string, unknown>[] = [
      { id: "msg_bad1", type: "synthetic", text: "injected", metadata: { source: "someone-else", state: "completed" } },
      { id: "msg_bad2", type: "synthetic", text: "missing state", metadata: { source: "subagent", childID: "ses_c" } },
      { id: "msg_bad3", type: "synthetic", text: "empty child", metadata: { source: "subagent", childID: "", state: "completed" } },
      { id: "msg_bad4", type: "synthetic", text: "unstructured no-meta" },
    ]
    for (const row of unknownRows) {
      expect(projectHistory([row])).toBe("invalid")
    }

    const { fireContext } = await makeHostHarness({
      listing: [
        { id: "msg_u1", type: "user", text: "hello" },
        unknownRows[0]!,
      ],
    })
    const opts = await fireContext({
      messages: [wireMsg("msg_u1", "user", "hello"), wireMsg("msg_bad1", "user", "injected")],
    })
    const stamp = stampFromOptions(opts)
    expect(stamp["history"]).toBe("invalid")
    const rows = stamp["rows"]
    expect(Array.isArray(rows)).toBe(true)
    if (Array.isArray(rows)) {
      expect(rows.find((row) => Reflect.get(row, "id") === "msg_bad1")).toMatchObject({ kind: "other" })
    }
  })

  test("6. compaction folds unconsumed native synthetic with kind:\"synthetic\" while skipping ses_fsub... notices and preserving legacy user envelopes", async () => {
    const nativeText = '<background-result kind="subagent" sessionID="ses_rev2" agent="reviewer-2" state="completed">done</background-result>'
    const fsubText = `<background-result kind="subagent" sessionID="${FSUB_SESSION}" state="completed">foreign done</background-result>`
    const { fireCompaction } = await makeHostHarness({
      stored: {
        [`bindings/${CHILD}`]: {
          version: 1,
          childSessionID: CHILD,
          foreignSessionID: "devin-foreign-1",
          turn: 1,
          phase: "acknowledged",
          digest: "d".repeat(64),
          foreignAck: { turn: 1, stopReason: "end_turn" },
          consumedInputs: ["msg_u1"],
        },
      },
      listing: [
        { id: "msg_u1", type: "user", text: "already delivered" },
        { id: "msg_u2", type: "user", text: "queued user follow-up" },
        {
          id: "msg_bg1",
          type: "synthetic",
          text: nativeText,
          metadata: { source: "subagent", childID: "ses_rev2", agent: "reviewer-2", state: "completed" },
        },
        {
          id: "msg_fsub1",
          type: "synthetic",
          text: fsubText,
          metadata: { source: "subagent", childID: FSUB_SESSION, agent: "antigravity-delegate", state: "completed" },
        },
        {
          id: FSUB_DONE_ID,
          type: "synthetic",
          text: "foreign completion",
          metadata: { source: "subagent", childID: "ses_other", state: "completed" },
        },
      ],
    })

    const compacted = await fireCompaction(CHILD)
    expect(compacted.result?.metadata).toEqual({
      source: "native-delegation",
      pendingInputs: [
        { id: "msg_u2", text: "queued user follow-up" },
        { id: "msg_bg1", text: nativeText, kind: "synthetic" },
      ],
    })

    expect(parsePendingInputs([{ id: "msg_u2", text: "legacy user" }])).toEqual([
      { id: "msg_u2", text: "legacy user" },
    ])
    expect(parsePendingInputs([{ id: "msg_bg1", text: nativeText, kind: "synthetic" }])).toEqual([
      { id: "msg_bg1", text: nativeText, kind: "synthetic" },
    ])
    expect(parsePendingInputs([{ id: "msg_bad", text: "x", kind: "other" }])).toBeUndefined()

    const parsedStamp = readConsumedStamp(
      asJsonValue({
        v: 1,
        evidence: "verified",
        rows: [],
        system: [],
        role: { agent: "devin-delegate", system: "", updates: [] },
        folded: compacted.result?.metadata?.["pendingInputs"],
      }),
    )
    expect(parsedStamp.kind).toBe("ok")
    if (parsedStamp.kind !== "ok") return

    const plan = planDelivery({
      stamp: parsedStamp.stamp,
      prompt: [],
      delivered: ["msg_u1"],
      roleDelivery: { agent: "devin-delegate", digest: roleMarkerDigest(parsedStamp.stamp.role) },
    })
    expect(plan.kind).toBe("deliver")
    if (plan.kind !== "deliver") return
    expect(splitDelivery(plan.text).body.pending).toEqual([
      { id: "msg_u2", kind: "user", text: "queued user follow-up" },
      { id: "msg_bg1", kind: "synthetic", text: nativeText },
    ])
    expect(plan.consumedInputs).toEqual(["msg_u1", "msg_u2", "msg_bg1"])

    const conflictPlan = planDelivery({
      stamp: consumedStamp({
        rows: [{ id: "msg_bg1", kind: "user", text: nativeText }],
        role: { agent: "devin-delegate", system: "", updates: [] },
        folded: [{ id: "msg_bg1", text: nativeText, kind: "synthetic" }],
      }),
      prompt: [{ role: "user", text: nativeText }],
      delivered: [],
      roleDelivery: { agent: "devin-delegate", digest: roleMarkerDigest({ agent: "devin-delegate", system: "", updates: [] }) },
    })
    expect(conflictPlan.kind).toBe("pause")

    const legacyUserVsSyntheticConflict = planDelivery({
      stamp: consumedStamp({
        rows: [{ id: "msg_legacy1", kind: "synthetic", text: nativeText }],
        role: { agent: "devin-delegate", system: "", updates: [] },
        folded: [{ id: "msg_legacy1", text: nativeText }],
      }),
      prompt: [{ role: "user", text: nativeText }],
      delivered: [],
      roleDelivery: { agent: "devin-delegate", digest: roleMarkerDigest({ agent: "devin-delegate", system: "", updates: [] }) },
    })
    expect(legacyUserVsSyntheticConflict.kind).toBe("pause")
  })

  test("7. role/instruction update on a trailing foreign-notice wake defers via foreign-subagent-notice idle instead of sending an unsolicited empty prompt", () => {
    const fsubText = `<background-result kind="subagent" sessionID="${FSUB_SESSION}" state="completed">nested done</background-result>`
    const plan = planDelivery({
      stamp: consumedStamp({
        rows: [
          { id: "msg_u1", kind: "user", text: "delegate work" },
          { id: "msg_fsub_notice", kind: "foreign-notice", text: fsubText },
        ],
        role: { agent: "devin-delegate", system: "updated role instructions", updates: ["new rule"] },
      }),
      prompt: [
        { role: "system", text: "updated role instructions" },
        { role: "user", text: "delegate work" },
        { role: "user", text: fsubText },
      ],
      delivered: ["msg_u1"],
      roleDelivery: {
        agent: "devin-delegate",
        digest: roleMarkerDigest({ agent: "devin-delegate", system: "prior role instructions", updates: [] }),
      },
    })
    expect(plan).toEqual({ kind: "idle", reason: "foreign-subagent-notice" })
  })

  test("8. planSeed suppresses trailing foreign-notice wake even with verified history and role system, while still delivering unanswered prompts", () => {
    const fsubText = `<background-result kind="subagent" sessionID="${FSUB_SESSION}" state="completed">nested done</background-result>`

    const suppressed = planSeed({
      stamp: consumedStamp({
        rows: [
          { id: "msg_u1", kind: "user", text: "delegate work" },
          { id: "msg_fsub_notice", kind: "foreign-notice", text: fsubText },
        ],
        role: { agent: "devin-delegate", system: "You are a scoped helper.", updates: ["rule 1"] },
        history: [
          { id: "msg_u1", kind: "user", text: "delegate work" },
          { id: "msg_a1", kind: "assistant", text: "Delegated." },
          { id: "msg_fsub_notice", kind: "foreign-subagent", text: fsubText },
        ],
      }),
      prompt: [
        { role: "system", text: "You are a scoped helper." },
        { role: "user", text: "delegate work" },
        { role: "user", text: fsubText },
      ],
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(suppressed).toEqual({ kind: "idle", reason: "foreign-subagent-notice" })

    const modelSwitchPrompt = planSeed({
      stamp: consumedStamp({
        rows: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_u2", kind: "user", text: "turn 2 on new model" },
        ],
        role: { agent: "devin-delegate", system: "You are a scoped helper.", updates: [] },
        history: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "assistant", text: "reply 1" },
          { id: "msg_u2", kind: "user", text: "turn 2 on new model" },
        ],
      }),
      prompt: [
        { role: "system", text: "You are a scoped helper." },
        { role: "user", text: "turn 1" },
        { role: "user", text: "turn 2 on new model" },
      ],
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(modelSwitchPrompt.kind).toBe("deliver")

    const unansweredBeforeNotice = planSeed({
      stamp: consumedStamp({
        rows: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_u2", kind: "user", text: "queued user follow-up" },
          { id: "msg_fsub_notice", kind: "foreign-notice", text: fsubText },
        ],
        role: { agent: "devin-delegate", system: "You are a scoped helper.", updates: [] },
        history: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "assistant", text: "reply 1" },
          { id: "msg_u2", kind: "user", text: "queued user follow-up" },
          { id: "msg_fsub_notice", kind: "foreign-subagent", text: fsubText },
        ],
      }),
      prompt: [
        { role: "system", text: "You are a scoped helper." },
        { role: "user", text: "turn 1" },
        { role: "user", text: "queued user follow-up" },
        { role: "user", text: fsubText },
      ],
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(unansweredBeforeNotice.kind).toBe("deliver")
  })

  test("9. planSeed and planDelivery both return foreign-subagent-notice idle when trailing host-context synthetics precede a foreign-notice wake, while still delivering subsequent user inputs and preserving projectHistory", () => {
    const fsubText = `<background-result kind="subagent" sessionID="${FSUB_SESSION}" state="completed">nested done</background-result>`
    const restartRow = {
      id: "msg_host_restart",
      type: "synthetic",
      text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
      metadata: { notice: "restart" },
    }
    const instructionRow = {
      id: "msg_host_instr",
      type: "synthetic",
      text: "Instructions from: /repo/AGENTS.md\n# Rules",
      metadata: { instruction: { paths: ["/repo/AGENTS.md"] } },
    }
    const reminderRow = {
      id: "msg_host_reminder",
      type: "synthetic",
      text: "<system-reminder>\nYou are NO LONGER in Plan mode.\n</system-reminder>",
    }
    const fsubRow = {
      id: "msg_fsub_notice",
      type: "synthetic",
      text: fsubText,
      metadata: { source: "subagent", childID: FSUB_SESSION, agent: "antigravity-delegate", state: "completed" },
    }

    expect(classifyContextRow(restartRow)).toBe("other")
    expect(classifyContextRow(instructionRow)).toBe("other")
    expect(classifyContextRow(reminderRow)).toBe("other")
    expect(classifyContextRow(fsubRow)).toBe("foreign-notice")

    const idleListing = [
      { id: "msg_u1", type: "user", text: "delegate work" },
      { id: "msg_a1", type: "assistant", text: "Delegated." },
      restartRow,
      instructionRow,
      reminderRow,
      fsubRow,
    ]
    const idleHistory = projectHistory(idleListing)
    expect(idleHistory).toEqual([
      { id: "msg_u1", kind: "user", text: "delegate work" },
      { id: "msg_a1", kind: "assistant", text: "Delegated." },
      { id: restartRow.id, kind: "user", text: restartRow.text },
      { id: instructionRow.id, kind: "user", text: instructionRow.text },
      { id: reminderRow.id, kind: "user", text: reminderRow.text },
      { id: fsubRow.id, kind: "foreign-subagent", text: fsubText },
    ])

    const idleStamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "delegate work" },
        { id: restartRow.id, kind: "other", text: restartRow.text },
        { id: instructionRow.id, kind: "other", text: instructionRow.text },
        { id: reminderRow.id, kind: "other", text: reminderRow.text },
        { id: fsubRow.id, kind: "foreign-notice", text: fsubText },
      ],
      role: { agent: "devin-delegate", system: "You are a scoped helper.", updates: ["rule 1"] },
      history: idleHistory,
    })
    const idlePrompt = [
      { role: "system", text: "You are a scoped helper." },
      { role: "user", text: "delegate work" },
      { role: "user", text: restartRow.text },
      { role: "user", text: instructionRow.text },
      { role: "user", text: reminderRow.text },
      { role: "user", text: fsubText },
    ] as const

    expect(
      planSeed({
        stamp: idleStamp,
        prompt: idlePrompt,
        priorCursor: ["msg_u1"],
        requireHistory: true,
      }),
    ).toEqual({ kind: "idle", reason: "foreign-subagent-notice" })

    expect(
      planDelivery({
        stamp: idleStamp,
        prompt: idlePrompt,
        delivered: ["msg_u1"],
        roleDelivery: {
          agent: "devin-delegate",
          digest: roleMarkerDigest({ agent: "devin-delegate", system: "prior role instructions", updates: [] }),
        },
      }),
    ).toEqual({ kind: "idle", reason: "foreign-subagent-notice" })

    const followUpListing = [
      ...idleListing,
      { id: "msg_u2", type: "user", text: "follow up after host context" },
    ]
    const followUpHistory = projectHistory(followUpListing)
    expect(followUpHistory).toEqual([
      { id: "msg_u1", kind: "user", text: "delegate work" },
      { id: "msg_a1", kind: "assistant", text: "Delegated." },
      { id: restartRow.id, kind: "user", text: restartRow.text },
      { id: instructionRow.id, kind: "user", text: instructionRow.text },
      { id: reminderRow.id, kind: "user", text: reminderRow.text },
      { id: fsubRow.id, kind: "foreign-subagent", text: fsubText },
      { id: "msg_u2", kind: "user", text: "follow up after host context" },
    ])

    const followUpStamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "delegate work" },
        { id: restartRow.id, kind: "other", text: restartRow.text },
        { id: instructionRow.id, kind: "other", text: instructionRow.text },
        { id: reminderRow.id, kind: "other", text: reminderRow.text },
        { id: fsubRow.id, kind: "foreign-notice", text: fsubText },
        { id: "msg_u2", kind: "user", text: "follow up after host context" },
      ],
      role: { agent: "devin-delegate", system: "You are a scoped helper.", updates: [] },
      history: followUpHistory,
    })
    const followUpPrompt = [
      { role: "system", text: "You are a scoped helper." },
      { role: "user", text: "delegate work" },
      { role: "user", text: restartRow.text },
      { role: "user", text: instructionRow.text },
      { role: "user", text: reminderRow.text },
      { role: "user", text: fsubText },
      { role: "user", text: "follow up after host context" },
    ] as const

    const seededDeliver = planSeed({
      stamp: followUpStamp,
      prompt: followUpPrompt,
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(seededDeliver.kind).toBe("deliver")
    if (seededDeliver.kind === "deliver") {
      expect(seededDeliver.consumedInputs).toEqual([
        "msg_u1",
        "msg_a1",
        restartRow.id,
        instructionRow.id,
        reminderRow.id,
        fsubRow.id,
        "msg_u2",
      ])
      expect(splitDelivery(seededDeliver.text).body.transcript?.map((row) => row.id)).toContain(restartRow.id)
      expect(splitDelivery(seededDeliver.text).body.transcript?.map((row) => row.id)).toContain("msg_u2")
    }

    const continuedDeliver = planDelivery({
      stamp: followUpStamp,
      prompt: followUpPrompt,
      delivered: ["msg_u1"],
      roleDelivery: {
        agent: "devin-delegate",
        digest: roleMarkerDigest(followUpStamp.role),
      },
    })
    expect(continuedDeliver.kind).toBe("deliver")
    if (continuedDeliver.kind === "deliver") {
      expect(splitDelivery(continuedDeliver.text).body.pending).toEqual([
        { id: "msg_u2", kind: "user", text: "follow up after host context" },
      ])
      expect(continuedDeliver.consumedInputs).toEqual(["msg_u1", "msg_u2"])
    }
  })
})
