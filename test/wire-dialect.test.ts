// MH-01 S0a (REQ-HARN-01, REQ-HARN-02, REQ-HARN-05): the wire-dialect
// boundary, the normalized failure class, Devin parity and the selectable
// fake dialect. Vendor wire keys must live only in src/wire-dialect.ts,
// test/fake-acp.ts, test/support/dialect-fixtures.ts and test/fixtures/** —
// the falsifier below scans executable source (comments stripped) for
// scattered literals.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, AcpError, type SessionUpdate, type UpdateMeta } from "../src/acp"
import { fakeEngineSpawn, FAKE_BIN } from "./support/engine"
import { AGY_WIRE, DEVIN_WIRE } from "./support/dialect-fixtures"
import { antigravityDialect, cursorDialect, devinDialect, freebuffDialect, standardDialect, type FailureClass } from "../src/wire-dialect"

const dirs: string[] = []
const clients: Acp[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

// ── falsifier machinery ──────────────────────────────────────────────────
// Comment-aware source scanner: line and block comments are stripped before
// matching so prose may name the wire, while strings/code may not.

const stripComments = (source: string): string => {
  let out = ""
  let i = 0
  let state: "code" | "line" | "block" | "sq" | "dq" | "tpl" = "code"
  while (i < source.length) {
    const c = source[i]!
    const next = source[i + 1]
    if (state === "line") {
      if (c === "\n") {
        state = "code"
        out += c
      }
      i += 1
      continue
    }
    if (state === "block") {
      if (c === "*" && next === "/") {
        state = "code"
        i += 2
        continue
      }
      if (c === "\n") out += c
      i += 1
      continue
    }
    const quote = state === "sq" ? "'" : state === "dq" ? '"' : state === "tpl" ? "`" : undefined
    if (quote !== undefined) {
      if (c === "\\") {
        out += c + (next ?? "")
        i += 2
        continue
      }
      if (c === quote) state = "code"
      out += c
      i += 1
      continue
    }
    if (c === "/" && next === "/") {
      state = "line"
      i += 2
      continue
    }
    if (c === "/" && next === "*") {
      state = "block"
      i += 2
      continue
    }
    if (c === "'") state = "sq"
    else if (c === '"') state = "dq"
    else if (c === "`") state = "tpl"
    out += c
    i += 1
  }
  return out
}

const VENDOR_PATTERNS = [/cognition\.ai/, /agy\.security/, /terminal_exit/]

const vendorLiterals = (source: string): string[] => {
  const stripped = stripComments(source)
  const hits: string[] = []
  const lines = stripped.split("\n")
  for (let line = 0; line < lines.length; line += 1) {
    for (const pattern of VENDOR_PATTERNS) {
      if (pattern.test(lines[line]!)) hits.push(`${line + 1}: ${lines[line]!.trim()}`)
    }
  }
  return hits
}

const SCAN_ALLOWED = new Set([
  "src/wire-dialect.ts",
  "test/fake-acp.ts",
  "test/support/dialect-fixtures.ts",
  // The scanner's own self-check strings are deliberate sensitivity probes.
  "test/wire-dialect.test.ts",
])

const walkSources = (root: string, dir: string, sink: string[]): void => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    const rel = path.slice(root.length + 1)
    if (statSync(path).isDirectory()) {
      if (rel === "test/fixtures" || rel === "test/e2e" || entry === "node_modules") continue
      walkSources(root, path, sink)
      continue
    }
    if (!/\.(ts|tsx|mjs)$/.test(entry)) continue
    sink.push(rel)
  }
}

const scanVendorLiterals = (): string[] => {
  const root = join(import.meta.dirname, "..")
  const files: string[] = []
  for (const top of ["src", "test", "bin", "scripts"]) {
    walkSources(root, join(root, top), files)
  }
  for (const top of ["index.ts", "tui.tsx", "native-delegate-provider.mjs"]) {
    files.push(top)
  }
  const offenders: string[] = []
  for (const file of files) {
    if (SCAN_ALLOWED.has(file)) continue
    const hits = vendorLiterals(readFileSync(join(root, file), "utf8"))
    for (const hit of hits) offenders.push(`${file}:${hit}`)
  }
  return offenders
}

// ── wire-dialect-boundary ────────────────────────────────────────────────

describe("wire-dialect-boundary", () => {
  test("each dialect declares its display label and env-preserve surface (MH-33)", () => {
    expect(devinDialect.displayName).toBe("Devin")
    expect(antigravityDialect.displayName).toBe("Antigravity")
    expect(standardDialect.displayName).toBe("ACP")
    // Vendor contract namespaces are the dialect's own declared fact —
    // `devin` carries DEVIN_*, `antigravity` its Google/AGY family, and the
    // standard dialect declares none (only the shared ND_* bridge survives).
    expect(devinDialect.envPreserve?.test("DEVIN_TOKEN")).toBe(true)
    expect(devinDialect.envPreserve?.test("GEMINI_API_KEY")).toBe(false)
    expect(antigravityDialect.envPreserve?.test("GEMINI_API_KEY")).toBe(true)
    expect(antigravityDialect.envPreserve?.test("GOOGLE_APPLICATION_CREDENTIALS")).toBe(true)
    expect(antigravityDialect.envPreserve?.test("DEVIN_TOKEN")).toBe(false)
    expect(standardDialect.envPreserve).toBeUndefined()
  })

  test("a vendor _meta frame is typed at the ACP client seam", async () => {
    const dir = tempDir("wd-boundary-")
    const metas: (UpdateMeta | undefined)[] = []
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [FAKE_BIN, "acp"],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5_000,
      env: { FAKE_ACP_SCENARIO: "basic", FAKE_ACP_LOG: "" },
      events: {
        onUpdate: (_sessionId, _update, meta) => {
          metas.push(meta)
        },
      },
    })
    clients.push(acp)
    const session = await acp.newSession(dir)
    await acp.prompt(session.sessionId, "observe me")
    // The scripted turn carries cognition.ai/inferenceToolName + usage meta;
    // the boundary must deliver them as typed fields on the update event.
    expect(metas.some((meta) => meta?.toolName === "exec")).toBe(true)
    expect(metas.some((meta) => meta?.commandNames?.includes("echo"))).toBe(true)
    expect(metas.some((meta) => meta?.inputTokens === 1100 && meta?.outputTokens === 134)).toBe(true)
  })

  test("executable vendor literals live only in the dialect, the fake and fixtures", () => {
    // The scanner itself is non-vacuous: code literals are caught, comments are not.
    expect(vendorLiterals('const k = "cognition.ai/errorKind"').length).toBe(1)
    expect(vendorLiterals('// cognition.ai/errorKind\n/* agy.security */\nconst k = 1').length).toBe(0)
    expect(scanVendorLiterals()).toEqual([])
  })
})

describe("Antigravity vendor session catalog (MH-71)", () => {
  const valid = {
    currentModelId: "gemini-4-hydrogen-xhigh",
    availableModels: [
      { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
      { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", description: "Fast" },
      { modelId: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)" },
    ],
  }

  test("only Antigravity decodes the vendor model list and keeps currentModelId out of the selection surface", () => {
    expect(antigravityDialect.sessionVendorCatalog?.({ models: valid })).toEqual({
      kind: "catalog",
      catalog: {
        availableModelIds: [
          "gemini-4-hydrogen-xhigh",
          "gemini-3.8-flash-high",
          "claude-opus-4-6-thinking",
        ],
      },
    })
    expect(devinDialect.sessionVendorCatalog).toBeUndefined()
    expect(standardDialect.sessionVendorCatalog).toBeUndefined()
    expect(freebuffDialect.sessionVendorCatalog).toBeUndefined()
  })

  test("an explicit empty vendor list remains distinct from an absent carrier", () => {
    expect(antigravityDialect.sessionVendorCatalog?.({ models: { availableModels: [] } })).toEqual({
      kind: "catalog", catalog: { availableModelIds: [] },
    })
    expect(antigravityDialect.sessionVendorCatalog?.({})).toEqual({ kind: "absent" })
  })

  test("one malformed member rejects the whole vendor observation", () => {
    const malformed = [
      [],
      { availableModels: {} },
      { availableModels: ["gemini-4-hydrogen-xhigh"] },
      { availableModels: [{ modelId: "" }] },
      { availableModels: [{ modelId: "gemini-4-hydrogen-xhigh", name: 7 }] },
      { availableModels: [{ modelId: "gemini-4-hydrogen-xhigh", description: false }] },
      { availableModels: [{ modelId: "gemini-4-hydrogen-xhigh", description: null }] },
      { availableModels: [{ modelId: "gemini-4-hydrogen-xhigh" }, { modelId: 7 }] },
    ]
    for (const value of malformed) expect(antigravityDialect.sessionVendorCatalog?.({ models: value })).toEqual({ kind: "malformed" })
  })

})

// ── failure-class-table ──────────────────────────────────────────────────

describe("failure-class-table", () => {
  const K = DEVIN_WIRE.meta
  const cases: readonly {
    readonly name: string
    readonly code: number
    readonly data?: Record<string, unknown>
    readonly failureClass: FailureClass
    readonly terminal: boolean
  }[] = [
    // Every recognized normalized Devin kind → its class (all terminal).
    { name: "QuotaExhausted", code: -32099, data: { [K.errorKind]: "QuotaExhausted" }, failureClass: "quota", terminal: true },
    { name: "ServerRefusal", code: -32602, data: { [K.errorKind]: "ServerRefusal" }, failureClass: "refusal", terminal: true },
    { name: "ServerSideRefusal", code: -32602, data: { [K.errorKind]: "ServerSideRefusal" }, failureClass: "refusal", terminal: true },
    { name: "ServerRefused", code: -32602, data: { [K.errorKind]: "ServerRefused" }, failureClass: "refusal", terminal: true },
    { name: "RequestRefused", code: -32602, data: { [K.errorKind]: "RequestRefused" }, failureClass: "refusal", terminal: true },
    { name: "RequestRefusal", code: -32602, data: { [K.errorKind]: "RequestRefusal" }, failureClass: "refusal", terminal: true },
    { name: "refusal bare", code: -32602, data: { [K.errorKind]: "refusal" }, failureClass: "refusal", terminal: true },
    { name: "Refused", code: -32602, data: { [K.errorKind]: "Refused" }, failureClass: "refusal", terminal: true },
    { name: "Unauthenticated", code: -32602, data: { [K.errorKind]: "Unauthenticated" }, failureClass: "auth", terminal: true },
    { name: "AuthFlowError", code: -32602, data: { [K.errorKind]: "AuthFlowError" }, failureClass: "auth", terminal: true },
    { name: "AuthExpired", code: -32602, data: { [K.errorKind]: "AuthExpired" }, failureClass: "auth", terminal: true },
    { name: "ExpiredAuthentication", code: -32602, data: { [K.errorKind]: "ExpiredAuthentication" }, failureClass: "auth", terminal: true },
    { name: "CredentialsExpired", code: -32602, data: { [K.errorKind]: "CredentialsExpired" }, failureClass: "auth", terminal: true },
    { name: "PermissionDenied", code: -32602, data: { [K.errorKind]: "PermissionDenied" }, failureClass: "invalid", terminal: true },
    { name: "InvalidRequest", code: -32602, data: { [K.errorKind]: "InvalidRequest" }, failureClass: "invalid", terminal: true },
    { name: "UnsupportedRequest", code: -32602, data: { [K.errorKind]: "UnsupportedRequest" }, failureClass: "invalid", terminal: true },
    { name: "UnsupportedPolicy", code: -32602, data: { [K.errorKind]: "UnsupportedPolicy" }, failureClass: "invalid", terminal: true },
    { name: "UnsupportedOperation", code: -32602, data: { [K.errorKind]: "UnsupportedOperation" }, failureClass: "invalid", terminal: true },
    // Normalization: non-alphanumeric characters delete before matching.
    { name: "hyphenated spelling", code: -32602, data: { [K.errorKind]: "Server-Side Refusal" }, failureClass: "refusal", terminal: true },
    // The vendor's real snake_case kind spellings (witnessed on the live
    // -32011 daily-quota refusal, Devin 3000.11.234 — and the enum the CLI's
    // own `/debug-echo` fixture emits). The kind outranks the vendor's
    // optimistic `retryable:true` flag: a daily-quota refusal is terminal.
    { name: "resource_exhausted", code: -32011, data: { [K.errorKind]: "resource_exhausted", [K.retryable]: true }, failureClass: "quota", terminal: true },
    { name: "subscription_limit_reached", code: -32011, data: { [K.errorKind]: "subscription_limit_reached" }, failureClass: "quota", terminal: true },
    { name: "quota_exhausted", code: -32011, data: { [K.errorKind]: "quota_exhausted" }, failureClass: "quota", terminal: true },
    { name: "content_filter", code: -32011, data: { [K.errorKind]: "content_filter" }, failureClass: "refusal", terminal: true },
    { name: "auth_required", code: -32011, data: { [K.errorKind]: "auth_required" }, failureClass: "auth", terminal: true },
    // The transient enum spellings stay unclassified — never terminal on
    // kind alone; the vendor's own retryable flag carries their posture.
    { name: "unavailable", code: -32011, data: { [K.errorKind]: "unavailable" }, failureClass: "unknown", terminal: false },
    { name: "deadline_exceeded", code: -32011, data: { [K.errorKind]: "deadline_exceeded" }, failureClass: "unknown", terminal: false },
    { name: "session_busy", code: -32011, data: { [K.errorKind]: "session_busy" }, failureClass: "unknown", terminal: false },
    // Code evidence with no dialect refinement.
    { name: "-32000 no kind", code: -32000, failureClass: "auth", terminal: true },
    { name: "-32601 no kind", code: -32601, failureClass: "invalid", terminal: true },
    { name: "-32600 no kind", code: -32600, failureClass: "invalid", terminal: true },
    { name: "-32602 no kind", code: -32602, failureClass: "invalid", terminal: true },
    // A recognized kind outranks the retryable flag; the class stays terminal.
    { name: "kind beats flag", code: -32099, data: { [K.errorKind]: "Unauthenticated", retryable: true }, failureClass: "auth", terminal: true },
    // Permanent code evidence stays terminal when the class is otherwise non-terminal.
    { name: "permanent code beats flag", code: -32602, data: { retryable: true }, failureClass: "invalid", terminal: true },
    // Retryable flag alone → retryable, never terminal.
    { name: "retryable flag", code: -32099, data: { retryable: true }, failureClass: "retryable", terminal: false },
    // The Devin vendor retryable key unions into the same evidence.
    { name: "vendor retryable key", code: -32099, data: { [K.retryable]: true }, failureClass: "retryable", terminal: false },
    // Unclassified kinds and bare failures → unknown, non-terminal.
    { name: "unrecognized kind", code: -32099, data: { [K.errorKind]: "RateLimited" }, failureClass: "unknown", terminal: false },
    { name: "no evidence", code: -32099, failureClass: "unknown", terminal: false },
  ]

  for (const row of cases) {
    test(`${row.name}: ${row.failureClass}/${row.terminal ? "terminal" : "non-terminal"}`, () => {
      const error = new AcpError(row.code, `${row.name} wire message`, row.data, "session/prompt", devinDialect)
      expect(error.failureClass).toBe(row.failureClass)
      expect(error.terminal).toBe(row.terminal)
    })
  }
})

// ── failure-class-antigravity (Decision 180) ─────────────────────────────

describe("failure-class-antigravity", () => {
  const quotaCases: readonly {
    readonly name: string
    readonly code: number
    readonly message: string
    readonly data?: Record<string, unknown>
    readonly expectedKind?: string
  }[] = [
    { name: "message-only quota exhausted", code: -32603, message: "You have exhausted your quota on this model." },
    { name: "insufficient G1 credits", code: -32603, message: "INSUFFICIENT_G1_CREDITS_BALANCE: Out of credits" },
    { name: "out of credits phrase", code: -32011, message: "Out of credits for current billing period" },
    { name: "spend cap breached", code: -32603, message: "Request rejected: spend cap breached" },
    { name: "structured MODEL_QUOTA_EXHAUSTED", code: -32011, message: "quota reached", data: { reason: "MODEL_QUOTA_EXHAUSTED" }, expectedKind: "MODEL_QUOTA_EXHAUSTED" },
    { name: "structured RESOURCE_EXHAUSTED", code: -32603, message: "RPC error", data: { status: "RESOURCE_EXHAUSTED", user_message: "Model quota exhausted" }, expectedKind: "RESOURCE_EXHAUSTED" },
    { name: "STOP_REASON_QUOTA_EXHAUSTED", code: -32011, message: "Prompt stopped with STOP_REASON_QUOTA_EXHAUSTED", data: { errorKind: "STOP_REASON_QUOTA_EXHAUSTED" }, expectedKind: "STOP_REASON_QUOTA_EXHAUSTED" },
  ]

  for (const row of quotaCases) {
    test(`${row.name} classifies as terminal quota`, () => {
      const error = new AcpError(row.code, row.message, row.data, "session/prompt", antigravityDialect)
      expect(error.failureClass).toBe("quota")
      expect(error.terminal).toBe(true)
      expect(error.retryable).toBe(false)
      if (row.expectedKind !== undefined) expect(error.errorKind).toBe(row.expectedKind)
    })
  }

  test("serving capacity overload is never misclassified as quota exhaustion", () => {
    const capacity = new AcpError(-32603, "RESOURCE_EXHAUSTED: MODEL_CAPACITY_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
    expect(capacity.failureClass).toBe("unknown")
    expect(capacity.terminal).toBe(false)

    const overloaded = new AcpError(-32603, "OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST", undefined, "session/prompt", antigravityDialect)
    expect(overloaded.failureClass).toBe("unknown")
    expect(overloaded.terminal).toBe(false)
  })
})

// ── failure-class-devin-parity ───────────────────────────────────────────

describe("failure-class-devin-parity", () => {
  test("a recognized kind preserves raw fields for provenance and the vendor retryable union", () => {
    const error = new AcpError(
      -32602,
      "refused by the foreign side",
      {
        [DEVIN_WIRE.meta.errorKind]: "QuotaExhausted",
        [DEVIN_WIRE.meta.userMessage]: "plan quota is exhausted",
        [DEVIN_WIRE.meta.retryable]: true,
        [DEVIN_WIRE.meta.lockHolderPid]: 4242,
        detail: { retained: [1, false, null] },
      },
      "session/prompt",
      devinDialect,
    )
    // The kind wins the class and stays terminal — the flag only widens evidence.
    expect(error.failureClass).toBe("quota")
    expect(error.terminal).toBe(true)
    // Provenance fields are preserved verbatim, nothing is re-wrapped.
    expect(error.errorKind).toBe("QuotaExhausted")
    expect(error.userMessage).toBe("plan quota is exhausted")
    expect(error.lockHolderPid).toBe(4242)
    expect(error.retryable).toBe(true)
    expect(error.code).toBe(-32602)
    expect(error.wireMessage).toBe("refused by the foreign side")
  })
})

// ── fake-dialect-selectable ──────────────────────────────────────────────

describe("fake-dialect-selectable", () => {
  test("the antigravity dialect answers with its own identity while devin stays fake-devin", async () => {
    const dir = tempDir("wd-select-")
    const agy = await fakeEngineSpawn({ dialect: "antigravity" })({ cwd: dir, events: {} })
    clients.push(agy)
    expect(agy.initialized?.agentInfo?.name).toBe(AGY_WIRE.agentInfo.name)
    expect(agy.initialized?.authMethods?.map((m) => m.id)).toEqual(AGY_WIRE.authMethods.map((m) => m.id))
    const dev = await fakeEngineSpawn({ dialect: "devin" })({ cwd: dir, events: {} })
    clients.push(dev)
    expect(dev.initialized?.agentInfo?.name).toBe("fake-devin")
  })

  test("a standard antigravity turn carries no vendor meta and no extension notifications", async () => {
    const dir = tempDir("wd-select-")
    const run = async (dialect: "devin" | "antigravity") => {
      const metas: (UpdateMeta | undefined)[] = []
      const updates: SessionUpdate[] = []
      const observations: { type: string }[] = []
      const notifications: string[] = []
      const acp = await fakeEngineSpawn({ dialect, scenario: "rich" })({
        cwd: dir,
        events: {
          onUpdate: (_sid, update, meta) => {
            updates.push(update)
            metas.push(meta)
          },
          onObservation: (obs) => observations.push(obs),
          onNotification: (method) => notifications.push(method),
        },
      })
      clients.push(acp)
      const session = await acp.newSession(dir)
      await acp.prompt(session.sessionId, "rich turn")
      return { metas, updates, observations, notifications }
    }
    const devin = await run("devin")
    const agy = await run("antigravity")
    // Standard frames parse identically on both arms — the scenario scripts
    // and the catalog stay scenario-owned on purpose.
    for (const arm of [devin, agy]) {
      expect(arm.updates.some((u) => u.sessionUpdate === "tool_call")).toBe(true)
      expect(arm.updates.some((u) => u.sessionUpdate === "usage_update")).toBe(true)
    }
    // The devin arm sees typed vendor meta and extension observations.
    expect(devin.metas.some((m) => m?.toolName !== undefined)).toBe(true)
    expect(devin.observations.some((o) => o.type === "turnStats")).toBe(true)
    expect(devin.observations.some((o) => o.type === "agentStopped")).toBe(true)
    // The antigravity arm emits no vendor meta and no extension method at all.
    expect(agy.metas.every((m) => m !== undefined && Object.keys(m).length === 0)).toBe(true)
    expect(agy.observations).toEqual([])
    expect(agy.notifications.every((m) => !m.startsWith("_"))).toBe(true)
    // No update-level vendor key survives the emitted frames either.
    expect(agy.updates.every((u) => u._meta === undefined || (typeof u._meta === "object" && u._meta !== null && Object.keys(u._meta).length === 0))).toBe(true)
  })

  test("an allow_always option's security warning is typed at the permission boundary", async () => {
    const dir = tempDir("wd-select-")
    let captured: { options?: readonly { optionId?: string; name?: string; kind?: string }[] } | undefined
    const acp = await fakeEngineSpawn({ dialect: "antigravity", scenario: "permission" })({
      cwd: dir,
      events: {
        onPermission: async (request) => {
          captured = request
          return { outcome: "selected", optionId: "perm-allow-once" }
        },
      },
    })
    clients.push(acp)
    const session = await acp.newSession(dir)
    await acp.prompt(session.sessionId, "needs approval")
    const always = captured?.options?.find((o) => o.kind === "allow_always")
    const warning = (always as { securityWarning?: { severity?: string; risk?: string } } | undefined)?.securityWarning
    expect(warning).toMatchObject({ severity: "high", risk: "prompt_injection" })
  })

  test("a standard -32000 auth error classifies auth+terminal without any vendor data", async () => {
    const dir = tempDir("wd-select-")
    const acp = await fakeEngineSpawn({ dialect: "antigravity", env: { FAKE_ACP_AUTH_REQUIRED: "1" } })({
      cwd: dir,
      events: {},
    })
    clients.push(acp)
    const failure = await acp.newSession(dir).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(AcpError)
    const error = failure as AcpError
    expect(error.code).toBe(-32000)
    expect(error.failureClass).toBe("auth")
    expect(error.terminal).toBe(true)
    expect(error.errorKind).toBeUndefined()
    expect(error.retryable).toBe(false)
  })

  // ── selector sensitivity (negative controls) ──────────────────────────
  // Both knobs must be load-bearing. Control A forces the fake's env wire
  // back to devin while the client negotiates antigravity: vendor data leaks
  // through, so the clean-wire assertions above are not vacuous — ignoring
  // FAKE_ACP_DIALECT would fail them. Control B does the inverse: a devin
  // client on a genuinely clean wire sees none of its vendor surface, so the
  // devin-arm assertions depend on the client dialect, not on the scenario.
  test("control A: a devin wire under the antigravity client leaks vendor frames — the env selector is load-bearing", async () => {
    const dir = tempDir("wd-select-")
    const updates: SessionUpdate[] = []
    const notifications: string[] = []
    const acp = await fakeEngineSpawn({ dialect: "antigravity", scenario: "rich", env: { FAKE_ACP_DIALECT: "devin" } })({
      cwd: dir,
      events: {
        onUpdate: (_sid, update) => updates.push(update),
        onNotification: (method) => notifications.push(method),
      },
    })
    clients.push(acp)
    expect(acp.initialized?.agentInfo?.name).not.toBe(AGY_WIRE.agentInfo.name)
    const session = await acp.newSession(dir)
    await acp.prompt(session.sessionId, "rich turn")
    // The dialect cannot see devin's keys, but the raw frames still carry
    // them — an ignored FAKE_ACP_DIALECT would turn the clean-wire arm of
    // every AG assertion above into exactly this leak.
    expect(updates.some((u) => u._meta !== undefined && Object.keys(u._meta as Record<string, unknown>).length > 0)).toBe(true)
    expect(notifications.some((m) => m.startsWith("_"))).toBe(true)
  })

  test("control B: an antigravity wire under the devin client shows no vendor surface — the client dialect is load-bearing", async () => {
    const dir = tempDir("wd-select-")
    const metas: (UpdateMeta | undefined)[] = []
    const notifications: string[] = []
    const acp = await fakeEngineSpawn({ dialect: "devin", scenario: "rich", env: { FAKE_ACP_DIALECT: "antigravity" } })({
      cwd: dir,
      events: {
        onUpdate: (_sid, _update, meta) => metas.push(meta),
        onNotification: (method) => notifications.push(method),
      },
    })
    clients.push(acp)
    expect(acp.initialized?.agentInfo?.name).toBe(AGY_WIRE.agentInfo.name)
    const session = await acp.newSession(dir)
    await acp.prompt(session.sessionId, "rich turn")
    expect(metas.every((m) => m !== undefined && Object.keys(m).length === 0)).toBe(true)
    expect(notifications.every((m) => !m.startsWith("_"))).toBe(true)
  })
})

// ── tool-facts ───────────────────────────────────────────────────────────
// MH-14 (REQ-HARN-01/15, REQ-NDEL-14): every dialect decodes its vendor
// tool input/output spellings into canonical ForeignToolFacts at the same
// boundary that owns vendor `_meta` keys. `rawInput`/`rawOutput` remain
// verbatim provenance — the facts are the typed read, never a relabeled
// record and never an invented operand.

describe("tool-facts", () => {
  test("devin decodes the standard tool spellings it already reports", () => {
    const exec = devinDialect.toolFacts?.({ name: "exec", kind: "execute",
      rawInput: { command: "ls -la", workdir: "/repo", timeout: 5, background: true } })
    expect(exec).toMatchObject({ command: "ls -la", workdir: "/repo", options: { timeout: 5, background: true } })
    const read = devinDialect.toolFacts?.({ name: "read", kind: "read",
      rawInput: { file_path: "/repo/a.ts", offset: 10, limit: 40 } })
    expect(read).toMatchObject({ path: "/repo/a.ts", line: { offset: 10 }, options: { limit: 40 } })
    const edit = devinDialect.toolFacts?.({ name: "edit", kind: "edit",
      rawInput: { file_path: "/repo/a.ts", old_string: "a", new_string: "b", replace_all: true } })
    expect(edit).toMatchObject({ path: "/repo/a.ts", options: { oldString: "a", newString: "b", replaceAll: true } })
  })

  test("devin grep: the vendor query spelling aliases to pattern only on a reported grep name", () => {
    const grep = devinDialect.toolFacts?.({ name: "grep", kind: "search",
      rawInput: { query: "TODO fixme", path: "src/", include: "*.ts" } })
    expect(grep).toMatchObject({ pattern: "TODO fixme", path: "src/", query: "TODO fixme", options: { include: "*.ts" } })
    // Any other name keeps `query` as free text — never a pattern, never a
    // generic-heading target.
    const other = devinDialect.toolFacts?.({ name: "acme.search", kind: "search", rawInput: { query: "TODO fixme" } })
    expect(other?.pattern).toBeUndefined()
    expect(other?.query).toBe("TODO fixme")
    const glob = devinDialect.toolFacts?.({ name: "glob", kind: "search",
      rawInput: { pattern: "*.ts", hidden: true, limit: 10 } })
    expect(glob).toMatchObject({ pattern: "*.ts", options: { hidden: true, limit: 10 } })
  })

  test("antigravity decodes command_line/working_dir and every witnessed path casing with line bounds", () => {
    const exec = antigravityDialect.toolFacts?.({ kind: "execute",
      rawInput: { command_line: "shasum -a 256 pkg.zip", working_dir: "/foreign/pkg" } })
    expect(exec).toMatchObject({ command: "shasum -a 256 pkg.zip", workdir: "/foreign/pkg" })
    for (const key of ["absolute_path", "absolutePath", "AbsolutePath"]) {
      const read = antigravityDialect.toolFacts?.({ kind: "read", rawInput: { [key]: "/f.ts" } })
      expect(read?.path).toBe("/f.ts")
    }
    // Inclusive line bounds decode to the host read arm's offset + count —
    // both witnessed casings agree.
    const pascal = antigravityDialect.toolFacts?.({ kind: "read",
      rawInput: { AbsolutePath: "/f.ts", StartLine: 41, EndLine: 60 } })
    expect(pascal).toMatchObject({ path: "/f.ts", line: { offset: 41, limit: 20 } })
    const snake = antigravityDialect.toolFacts?.({ kind: "read",
      rawInput: { absolute_path: "/f.ts", start_line: 5, end_line: 5 } })
    expect(snake?.line).toEqual({ offset: 5, limit: 1 })
    const endOnly = antigravityDialect.toolFacts?.({ kind: "read", rawInput: { absolute_path: "/f.ts", end_line: 60 } })
    expect(endOnly?.line).toEqual({ limit: 60 })
    // A contradictory range decodes no invented count.
    const reversed = antigravityDialect.toolFacts?.({ kind: "read",
      rawInput: { absolute_path: "/f.ts", start_line: 60, end_line: 41 } })
    expect(reversed?.line).toEqual({ offset: 60 })
  })

  test("a vendor output spelling is the readable output; the record stays untouched", () => {
    const agy = antigravityDialect.toolFacts?.({ kind: "execute",
      rawOutput: { commandLine: "git log", exitCode: 0, exit_code: 0, combinedOutput: "abc\n" } })
    expect(agy?.output).toBe("abc\n")
    const devinString = devinDialect.toolFacts?.({ name: "shell", kind: "execute", rawOutput: "plain\n" })
    expect(devinString?.output).toBe("plain\n")
    const devinRecord = devinDialect.toolFacts?.({ name: "read", kind: "read", rawOutput: { output: "file text" } })
    expect(devinRecord?.output).toBe("file text")
    // No reported output spells nothing — the field is absent, not "".
    const none = devinDialect.toolFacts?.({ name: "read", kind: "read", rawOutput: { exitCode: 0 } })
    expect(none?.output).toBeUndefined()
  })

  test("toolfacts-cmd-alias: devin's cmd operand decodes to the same command fact; other dialects do not decode it", () => {
    const aliased = devinDialect.toolFacts?.({ name: "exec", kind: "execute", rawInput: { cmd: "ls -la" } })
    expect(aliased).toMatchObject({ command: "ls -la" })
    // `command` stays canonical — an explicit command wins over the alias.
    const both = devinDialect.toolFacts?.({ name: "exec", kind: "execute", rawInput: { command: "ls -la", cmd: "pwd" } })
    expect(both?.command).toBe("ls -la")
    // The alias is Devin's — antigravity and standard leave it absent.
    expect(antigravityDialect.toolFacts?.({ kind: "execute", rawInput: { cmd: "ls -la" } })?.command).toBeUndefined()
    expect(standardDialect.toolFacts?.({ kind: "execute", rawInput: { cmd: "ls -la" } })?.command).toBeUndefined()
  })

  test("toolfacts-pascalcase: antigravity's declared PascalCase operand spellings decode; devin and standard stay absent", () => {
    const exec = antigravityDialect.toolFacts?.({ kind: "execute",
      rawInput: { CommandLine: "shasum -a 256 pkg.zip", WorkingDir: "/foreign/pkg" } })
    expect(exec).toMatchObject({ command: "shasum -a 256 pkg.zip", workdir: "/foreign/pkg" })
    const read = antigravityDialect.toolFacts?.({ kind: "read",
      rawInput: { AbsolutePath: "/f.ts", StartLine: 41, EndLine: 60 } })
    expect(read).toMatchObject({ path: "/f.ts", line: { offset: 41, limit: 20 } })
    // Dialect-owned spellings: the same record decodes nothing elsewhere.
    const pascal = { CommandLine: "x", WorkingDir: "/w", AbsolutePath: "/f.ts", StartLine: 1, EndLine: 9 }
    expect(devinDialect.toolFacts?.({ kind: "execute", rawInput: pascal })).toEqual({})
    expect(standardDialect.toolFacts?.({ kind: "execute", rawInput: pascal })).toEqual({})
  })

  test("antigravity file-write aliases decode without leaking into other dialects", () => {
    const rawInput = { TargetFile: "/foreign/probe.txt", CodeContent: "", Overwrite: true }
    expect(antigravityDialect.toolFacts?.({ kind: "edit", rawInput })).toEqual({ path: "/foreign/probe.txt", options: { content: "" } })
    expect(devinDialect.toolFacts?.({ kind: "edit", rawInput })).toEqual({})
    expect(standardDialect.toolFacts?.({ kind: "edit", rawInput })).toEqual({})
    expect(rawInput).toEqual({ TargetFile: "/foreign/probe.txt", CodeContent: "", Overwrite: true })
    const editInput = { TargetFile: "/foreign/existing.ts", TargetContent: "before", ReplacementContent: "", AllowMultiple: false }
    expect(antigravityDialect.toolFacts?.({ kind: "edit", rawInput: editInput }))
      .toEqual({ path: "/foreign/existing.ts", options: { oldString: "before", newString: "", replaceAll: false } })
    expect(devinDialect.toolFacts?.({ kind: "edit", rawInput: editInput })).toEqual({})
    expect(standardDialect.toolFacts?.({ kind: "edit", rawInput: editInput })).toEqual({})
  })

  test("serialized operand records decode once; malformed and non-record inputs stay absent", () => {
    for (const dialect of [devinDialect, antigravityDialect, standardDialect]) {
      expect(dialect.toolFacts?.({ kind: "read", rawInput: ' {"path":"/foreign/a.ts","offset":4,"limit":9} ' }))
        .toEqual({ path: "/foreign/a.ts", line: { offset: 4 }, options: { limit: 9 } })
      for (const rawInput of ["{bad", "null", "[]", '"{\\"path\\":\\"/foreign/a.ts\\"}"', "echo ordinary text", '{"path":17}']) {
        expect(dialect.toolFacts?.({ kind: "read", rawInput })).toEqual({})
      }
    }
  })

  test("the standard dialect decodes the shared table; unreported operands stay absent", () => {
    const facts = standardDialect.toolFacts?.({ kind: "execute", rawInput: { command: "x", file_path: "/p" } })
    expect(facts).toMatchObject({ command: "x", path: "/p" })
    expect(facts?.query).toBeUndefined()
    expect(facts?.line).toBeUndefined()
    expect(facts?.output).toBeUndefined()
    expect(standardDialect.toolFacts?.({ kind: "read", rawInput: { weird: 1 } })).toEqual({})
    expect(standardDialect.toolFacts?.({})).toEqual({})
  })

  test("parseToolCall strictly rejects conflicting aliases, malformed JSON/arrays, and malformed locations/diffs across dialects", () => {
    expect(devinDialect.parseToolCall?.({ name: "exec", kind: "execute", rawInput: { command: "ls -la", cmd: "pwd" } }).ok).toBe(false)
    expect(antigravityDialect.parseToolCall?.({ kind: "read", rawInput: { Path: "a.ts", TargetFile: "b.ts" } }).ok).toBe(false)
    expect(standardDialect.parseToolCall?.({ kind: "read", rawInput: "{bad" }).ok).toBe(false)
    expect(standardDialect.parseToolCall?.({ kind: "read", rawInput: "[]" }).ok).toBe(false)
    expect(standardDialect.parseToolCall?.({ kind: "read", rawInput: [] }).ok).toBe(false)
    expect(standardDialect.parseToolCall?.({ kind: "read", locations: [{ path: "" }] }).ok).toBe(false)
    expect(standardDialect.parseToolCall?.({ kind: "edit", diffs: [{ type: "diff", path: "a.ts" }] }).ok).toBe(false)
    expect(antigravityDialect.parseToolCall?.({ kind: "read", rawInput: { Path: "src/a.ts", file_path: "src/a.ts" } })).toEqual({
      ok: true,
      facts: { path: "src/a.ts" },
      paths: ["src/a.ts"],
    })
  })

  test("MH-22: antigravity decodes vendor file tool names to toolRole while devin and standard leave them unmapped", () => {
    const roles = [
      ["view_file", "read"],
      ["create_file", "write"],
      ["write_to_file", "write"],
      ["edit_file", "edit"],
      ["replace_file_content", "edit"],
    ] as const
    for (const [name, expectedRole] of roles) {
      expect(antigravityDialect.toolFacts?.({ name, rawInput: { path: "/repo/file.ts" } })?.toolRole).toBe(expectedRole)
      expect(devinDialect.toolFacts?.({ name, rawInput: { path: "/repo/file.ts" } })?.toolRole).toBeUndefined()
      expect(standardDialect.toolFacts?.({ name, rawInput: { path: "/repo/file.ts" } })?.toolRole).toBeUndefined()
    }
    for (const name of [undefined, "read", "write", "edit", "custom_agy_tool", "toString"]) {
      expect(antigravityDialect.toolFacts?.({ name, rawInput: { path: "/repo/file.ts" } })?.toolRole).toBeUndefined()
    }
  })

  test("MH-22: single-target locations and single unambiguous diffs supply path, edit old/new, and genuine write content without fabricating missing baselines", () => {
    expect(antigravityDialect.toolFacts?.({
      name: "view_file",
      kind: "read",
      locations: [{ path: "/repo/from-location.ts", line: 12 }, { path: "/repo/from-location.ts", line: 20 }],
    })).toEqual({
      toolRole: "read",
      path: "/repo/from-location.ts",
    })

    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      diffs: [{ type: "diff", path: "/repo/from-diff.ts", oldText: "before\n", newText: "after\n" }],
    })).toEqual({
      toolRole: "edit",
      path: "/repo/from-diff.ts",
      options: { oldString: "before\n", newString: "after\n" },
    })

    expect(antigravityDialect.toolFacts?.({
      name: "create_file",
      kind: "edit",
      locations: [{ path: "/repo/new-file.ts" }],
      diffs: [{ type: "diff", path: "/repo/new-file.ts", newText: "created body\n" }],
    })).toEqual({
      toolRole: "write",
      path: "/repo/new-file.ts",
      options: { content: "created body\n" },
    })

    // Missing baseline on edit or nameless edit is never fabricated as oldString: "" or promoted to content.
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      rawInput: { file_path: "/repo/probe.txt" },
      locations: [{ path: "/repo/probe.txt" }],
      diffs: [{ type: "diff", path: "/repo/probe.txt", newText: "ok" }],
    })).toEqual({
      toolRole: "edit",
      path: "/repo/probe.txt",
    })
    expect(antigravityDialect.toolFacts?.({
      kind: "edit",
      locations: [{ path: "/repo/probe.txt" }],
      diffs: [{ type: "diff", path: "/repo/probe.txt", newText: "ok" }],
    })).toEqual({
      path: "/repo/probe.txt",
    })

    // Multi-file locations or diffs do not guess a single target path or single-file diff operands.
    expect(antigravityDialect.toolFacts?.({
      name: "view_file",
      kind: "read",
      locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
    })).toEqual({
      toolRole: "read",
    })
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      diffs: [
        { type: "diff", path: "/repo/a.ts", oldText: "a\n", newText: "a2\n" },
        { type: "diff", path: "/repo/b.ts", oldText: "b\n", newText: "b2\n" },
      ],
    })).toEqual({
      toolRole: "edit",
    })
  })

  test("Phase 3D 1.4: antigravity 1.5.22 toolRoles and PascalCase spellings decode while vendor-owned tools stay unmapped and other dialects stay clean", () => {
    const roles = [
      ["read_file", "read"],
      ["view_file", "read"],
      ["write_file", "write"],
      ["create_file", "write"],
      ["write_to_file", "write"],
      ["edit_file", "edit"],
      ["replace_file_content", "edit"],
      ["run_command", "shell"],
      ["search_web", "webfetch"],
      ["invoke_subagent", "subagent"],
      ["run_workflow", "subagent"],
      ["swarm", "subagent"],
    ] as const
    for (const [name, expectedRole] of roles) {
      expect(antigravityDialect.toolFacts?.({ name, rawInput: {} })?.toolRole).toBe(expectedRole)
      expect(devinDialect.toolFacts?.({ name, rawInput: {} })?.toolRole).toBeUndefined()
      expect(standardDialect.toolFacts?.({ name, rawInput: {} })?.toolRole).toBeUndefined()
    }
    const vendorOwned = [
      "define_subagent",
      "manage_subagents",
      "manage_task",
      "schedule",
      "list_plugin_accounts",
      "search_marketplace",
      "ask_question",
      "generate_image",
      "send_message",
    ] as const
    for (const name of vendorOwned) {
      expect(antigravityDialect.toolFacts?.({ name, rawInput: {} })?.toolRole).toBeUndefined()
    }

    expect(antigravityDialect.toolFacts?.({
      name: "read_file",
      kind: "read",
      rawInput: { Path: "/repo/src/index.ts" },
    })).toEqual({
      toolRole: "read",
      path: "/repo/src/index.ts",
    })
    expect(antigravityDialect.toolFacts?.({
      name: "write_file",
      kind: "edit",
      rawInput: { Path: "/repo/src/out.ts", Content: "export const ok = true\n" },
    })).toEqual({
      toolRole: "write",
      path: "/repo/src/out.ts",
      options: { content: "export const ok = true\n" },
    })
    expect(antigravityDialect.toolFacts?.({
      name: "run_command",
      kind: "execute",
      rawInput: { Command: "git status", WaitMsBeforeAsync: 5000 },
      rawOutput: { output: "clean\n", exit_code: 0 },
    })).toEqual({
      toolRole: "shell",
      command: "git status",
      output: "clean\n",
      options: { timeout: 5000 },
    })
    expect(antigravityDialect.toolFacts?.({
      name: "search_web",
      rawInput: { Query: "ACP v2 plan schema" },
    })).toEqual({
      toolRole: "webfetch",
      query: "ACP v2 plan schema",
    })
    expect(antigravityDialect.toolFacts?.({
      name: "search_web",
      rawInput: { Url: "https://opencode.ai/v2" },
    })).toEqual({
      toolRole: "webfetch",
      url: "https://opencode.ai/v2",
    })
    expect(antigravityDialect.toolFacts?.({
      name: "search_web",
      rawInput: { URL: "https://opencode.ai/v2/docs" },
    })).toEqual({
      toolRole: "webfetch",
      url: "https://opencode.ai/v2/docs",
    })
    expect(antigravityDialect.toolFacts?.({
      name: "send_message",
      rawInput: { Recipient: "conv-123", Message: "hello" },
    })).toEqual({
      recipient: "conv-123",
    })
    expect(antigravityDialect.toolFacts?.({
      name: "invoke_subagent",
      kind: "other",
      rawInput: {
        Model: "inherit",
        Prompt: "Inspect wire dialect",
        Role: "Codebase Researcher",
        TypeName: "research",
      },
    })).toEqual({
      toolRole: "subagent",
      options: {
        subagentType: "research",
        description: "Codebase Researcher",
        prompt: "Inspect wire dialect",
        model: "inherit",
      },
    })
    expect(antigravityDialect.toolFacts?.({
      name: "run_workflow",
      kind: "other",
      rawInput: { Description: "Fan out lint checks" },
    })).toEqual({
      toolRole: "subagent",
      options: {
        description: "Fan out lint checks",
      },
    })

    const pascalOnly = {
      Path: "/repo/a.ts",
      Content: "body",
      Command: "pwd",
      Query: "q",
      Url: "https://example.com",
      Recipient: "conv-1",
      WaitMsBeforeAsync: 3000,
      TypeName: "research",
      Description: "desc",
      Role: "Scout",
      Prompt: "go",
      Model: "inherit",
    }
    expect(devinDialect.toolFacts?.({ kind: "other", rawInput: pascalOnly })).toEqual({})
    expect(standardDialect.toolFacts?.({ kind: "other", rawInput: pascalOnly })).toEqual({})
  })

  test("Phase 3D 1.4: multi-hunk same-file edit_file diffs stay on edit without promoting to patch while missing baselines and multi-file edits stay honest", () => {
    const multiHunk = antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      diffs: [
        { type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1\nconst keep = true\n", newText: "const a = 2\nconst keep = true\n" },
        { type: "diff", path: "/repo/src/app.ts", oldText: "return a\n", newText: "return a + 1\n" },
      ],
    })
    expect(multiHunk).toEqual({
      toolRole: "edit",
      path: "/repo/src/app.ts",
    })

    // Missing oldText in any hunk refuses to fabricate a patch.
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      diffs: [
        { type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1\n", newText: "const a = 2\n" },
        { type: "diff", path: "/repo/src/app.ts", newText: "return a + 1\n" },
      ],
    })).toEqual({
      toolRole: "edit",
      path: "/repo/src/app.ts",
    })

    // Multi-file diffs never promote to patch or guess a single path.
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      diffs: [
        { type: "diff", path: "/repo/src/a.ts", oldText: "a\n", newText: "a1\n" },
        { type: "diff", path: "/repo/src/b.ts", oldText: "b\n", newText: "b1\n" },
      ],
    })).toEqual({
      toolRole: "edit",
    })

    // Single-hunk edit_file remains toolRole edit with oldString/newString.
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      diffs: [{ type: "diff", path: "/repo/src/app.ts", oldText: "a\n", newText: "b\n" }],
    })).toEqual({
      toolRole: "edit",
      path: "/repo/src/app.ts",
      options: { oldString: "a\n", newString: "b\n" },
    })

    // Paths containing CR/LF are rejected by buildPatchText (no Patch.parse header injection).
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      kind: "edit",
      diffs: [
        { type: "diff", path: "/repo/src/a.ts\n*** Delete File: /etc/passwd", oldText: "a\n", newText: "b\n" },
        { type: "diff", path: "/repo/src/a.ts\n*** Delete File: /etc/passwd", oldText: "c\n", newText: "d\n" },
      ],
    })).toEqual({
      toolRole: "edit",
      path: "/repo/src/a.ts\n*** Delete File: /etc/passwd",
    })
  })

  test("subagentChildId decodes through dialect toolFacts spellings without hardcoding vendor keys in formatters", () => {
    expect(antigravityDialect.toolFacts?.({
      name: "invoke_subagent",
      rawOutput: { conversationId: "conv-agy-1" },
    })).toEqual({
      toolRole: "subagent",
      subagentChildId: "conv-agy-1",
    })
    expect(standardDialect.toolFacts?.({
      rawOutput: { subagentId: "sub-std-1" },
    })).toEqual({
      subagentChildId: "sub-std-1",
    })
    expect(standardDialect.toolFacts?.({
      rawOutput: { conversationId: "conv-agy-only" },
    })).toEqual({})
  })

  // NBR-06 repair (S3): the neutral context-overflow fact decodes inside the
  // owning dialect — Devin's `cognition.ai/errorKind: ContextOverflow` plus a
  // wellformed `contextLimitTokens` yields the typed fact; other dialects,
  // kinds and malformed payloads report nothing.
  test("errorData: context-overflow fact is decoded only for the owning dialect's vendor payload", () => {
    const { devinDialect, antigravityDialect } = require("../src/wire-dialect") as typeof import("../src/wire-dialect")
    expect(devinDialect.errorData?.({
      "cognition.ai/errorKind": "ContextOverflow",
      contextLimitTokens: 512,
    })).toMatchObject({ rawKind: "ContextOverflow", contextOverflowTokens: 512 })
    // Malformed values and non-overflow kinds contribute nothing.
    for (const data of [
      { "cognition.ai/errorKind": "ContextOverflow" },
      { "cognition.ai/errorKind": "ContextOverflow", contextLimitTokens: "512" },
      { "cognition.ai/errorKind": "ContextOverflow", contextLimitTokens: -1 },
      { "cognition.ai/errorKind": "QuotaExhausted", contextLimitTokens: 512 },
      {},
    ]) {
      expect(devinDialect.errorData?.(data)?.contextOverflowTokens).toBeUndefined()
    }
    // Antigravity has no mapping — absent means unreported, never guessed.
    expect(antigravityDialect.errorData?.({ "cognition.ai/errorKind": "ContextOverflow", contextLimitTokens: 512 })).toBeUndefined()
  })
})

describe("FB-03/F freebuffDialect _meta carriers", () => {
  const OBS = {
    instanceId: "fb-inst-01",
    status: "active",
    model: "alpha",
    admittedAt: "2026-10-24T00:00:00.000Z",
    expiresAt: "2026-10-24T01:00:00.000Z",
    remainingMs: 3_600_000,
    observedAt: "2026-10-24T00:00:05.000Z",
  }
  const carrier = (session: unknown): Record<string, unknown> => ({
    sessionUpdate: "session_info_update",
    _meta: { "freebuff/session": session },
  })

  test("updateMeta decodes freebuff/session only on session_info_update", async () => {
    const { freebuffDialect } = await import("../src/wire-dialect")
    expect(freebuffDialect.updateMeta?.(carrier(OBS))).toEqual({ freebuffSession: OBS })
    // Other variants carrying the same key decode nothing.
    expect(freebuffDialect.updateMeta?.({ sessionUpdate: "config_option_update", _meta: { "freebuff/session": OBS } })).toEqual({})
    expect(freebuffDialect.updateMeta?.({ sessionUpdate: "session_info_update" })).toEqual({})
    // Other dialects never claim the carrier.
    expect(devinDialect.updateMeta?.(carrier(OBS))).toEqual({})
    expect(antigravityDialect.updateMeta?.(carrier(OBS)) ?? {}).toEqual({})
  })

  test("updateMeta rejects malformed observations field-by-field", async () => {
    const { freebuffDialect } = await import("../src/wire-dialect")
    const bad: unknown[] = [
      { ...OBS, instanceId: "" },
      { ...OBS, status: "entitled-platinum" },
      { ...OBS, observedAt: "not-a-date" },
      { ...OBS, admittedAt: 123 },
      { ...OBS, remainingMs: "soon" },
      "freebuff/session",
      null,
    ]
    for (const session of bad) {
      expect(freebuffDialect.updateMeta?.(carrier(session))).toEqual({})
    }
  })

  test("updateMeta drops account wallet keys — the persisted child record is lease-only", async () => {
    const { freebuffDialect } = await import("../src/wire-dialect")
    const decoded = freebuffDialect.updateMeta?.(carrier({ ...OBS, freebucks: { balance: 7, prices: { alpha: 5 } }, walletAddress: "0xdead" }))
    expect(decoded).toEqual({ freebuffSession: OBS })
  })

  test("promptMeta decodes freebuff/run — session plus usage, malformed session drops the carrier", async () => {
    const { freebuffDialect } = await import("../src/wire-dialect")
    expect(freebuffDialect.promptMeta?.({ "freebuff/run": { usage: { credits: 1 }, session: OBS } })).toEqual({
      freebuffRun: { usage: { credits: 1 }, session: OBS },
    })
    expect(freebuffDialect.promptMeta?.({ "freebuff/run": { usage: { credits: 1 } } })).toEqual({
      freebuffRun: { usage: { credits: 1 } },
    })
    expect(freebuffDialect.promptMeta?.({ "freebuff/run": { session: { ...OBS, status: "bogus" } } })).toEqual({})
    expect(freebuffDialect.promptMeta?.({})).toEqual({})
    expect(freebuffDialect.promptMeta?.(null)).toEqual({})
    expect(devinDialect.promptMeta?.({ "freebuff/run": { session: OBS } })).toBeUndefined()
  })

  // FB-04: the request-direction half of the same carrier. The driver replays
  // a child's persisted lease observation on `session/load`; the worker
  // re-verifies every fact against the server, so decode is the only job here.
  test("FB-04 parseFreebuffResumeMeta decodes the session/load resume carrier field-by-field", async () => {
    const { parseFreebuffResumeMeta } = await import("../src/wire-dialect")
    expect(parseFreebuffResumeMeta({ "freebuff/session": OBS })).toEqual(OBS)
    expect(parseFreebuffResumeMeta({ "freebuff/model": "alpha", "freebuff/session": OBS })).toEqual(OBS)
    expect(parseFreebuffResumeMeta({ "freebuff/session": { ...OBS, status: "bogus" } })).toBeUndefined()
    expect(parseFreebuffResumeMeta({ "freebuff/session": { ...OBS, instanceId: "" } })).toBeUndefined()
    expect(parseFreebuffResumeMeta({ "freebuff/session": { ...OBS, observedAt: "not-a-date" } })).toBeUndefined()
    expect(parseFreebuffResumeMeta({ "freebuff/session": { ...OBS, freebucks: { balance: 9 } } })).toEqual(OBS)
    expect(parseFreebuffResumeMeta({})).toBeUndefined()
    expect(parseFreebuffResumeMeta(undefined)).toBeUndefined()
    expect(parseFreebuffResumeMeta(null)).toBeUndefined()
    expect(parseFreebuffResumeMeta("freebuff/session")).toBeUndefined()
  })

  test("FB-04 errorData declares a missing conversation only for the worker's own code", async () => {
    const { freebuffDialect, FREEBUFF_CONVERSATION_NOT_FOUND } = await import("../src/wire-dialect")
    expect(freebuffDialect.errorData?.({
      failureClass: "invalid",
      errorCode: FREEBUFF_CONVERSATION_NOT_FOUND,
    })).toEqual({ failureClass: "invalid", loadFailure: "not-found" })
    // The class alone is not the verdict: another -32002 stays generic.
    expect(freebuffDialect.errorData?.({ failureClass: "invalid" })).toEqual({ failureClass: "invalid" })
    expect(freebuffDialect.errorData?.({ errorCode: "freebuff-something-else" })).toEqual({})
    expect(freebuffDialect.errorData?.({ errorCode: 7 })).toEqual({})
    expect(freebuffDialect.errorData?.({})).toEqual({})
    // Only the dialect that owns the code claims the verdict.
    expect(devinDialect.errorData?.({ failureClass: "invalid", errorCode: FREEBUFF_CONVERSATION_NOT_FOUND })?.loadFailure).toBeUndefined()
    expect(antigravityDialect.errorData?.({ failureClass: "invalid", errorCode: FREEBUFF_CONVERSATION_NOT_FOUND })?.loadFailure).toBeUndefined()
  })
})

// FB-SAFETY (2026-10-25 incident): the admission-consent wire contract and
// the pinned 2.1.4 host evaluate-hook guard. The incident: a wildcard
// `*:* allow` resolved the consent ask's generic gate to `allow` with no
// card ever pending. The guard demotes ONLY our own action, only ever
// tightens, and only when the bridged quote validates — with the hook
// registered, the wildcard-allowed evaluation becomes a pending card; the
// mediation-side refusal (decided → cancelled) covers a host that never
// runs hooks at all.
describe("FB-SAFETY admission marker + evaluate guard", () => {
  const QUOTE = { key: "alpha", handle: "fbm1.alpha-h1", price: 5, balance: 10, instanceId: "cli:11111111-2222-3333-4444-555555555555", cwd: "/tmp/proj" }

  test("the marker decodes a valid quote and refutes malformed ones — absent stays absent", async () => {
    const { freebuffDialect } = await import("../src/wire-dialect")
    const decode = freebuffDialect.admissionMarker
    expect(decode).toBeDefined()
    expect(decode?.({ "freebuff/admission": QUOTE })).toMatchObject({ key: "alpha", handle: "fbm1.alpha-h1", price: 5, instanceId: "cli:11111111-2222-3333-4444-555555555555", cwd: "/tmp/proj" })
    expect(decode?.({ command: "ls" })).toBeUndefined()
    expect(decode?.(undefined)).toBeUndefined()
    expect(decode?.("not-an-object")).toBeUndefined()
    for (const marker of [
      { "freebuff/admission": { ...QUOTE, price: undefined } },
      { "freebuff/admission": { ...QUOTE, price: "5" } },
      { "freebuff/admission": { ...QUOTE, price: -1 } },
      { "freebuff/admission": { ...QUOTE, key: "" } },
      { "freebuff/admission": "admission" },
      { "freebuff/admission": null },
    ]) {
      expect(decode?.(marker)).toBe("invalid")
    }
    // Profile-gated: a non-Freebuff harness can never mint the authority.
    expect(devinDialect.admissionMarker).toBeUndefined()
    expect(antigravityDialect.admissionMarker).toBeUndefined()
    expect(standardDialect.admissionMarker).toBeUndefined()
  })

  test("the evaluate guard demotes a wildcard-allowed admission to a pending card — tighten-only, quote-validated", async () => {
    const { tightenFreebuffAdmissionEvaluation, FREEBUFF_ADMISSION_ACTION } = await import("../src/wire-dialect")
    expect(FREEBUFF_ADMISSION_ACTION).toBe("freebuff-admission")
    // The incident shape: host rules resolved allow; the card must pend.
    const incident = { action: "freebuff-admission", effect: "allow", metadata: { "freebuff.admission": QUOTE } }
    tightenFreebuffAdmissionEvaluation(incident)
    expect(incident.effect).toBe("ask")
    // An already-pending card stays pending.
    const pending = { action: "freebuff-admission", effect: "ask", metadata: { "freebuff.admission": QUOTE } }
    tightenFreebuffAdmissionEvaluation(pending)
    expect(pending.effect).toBe("ask")
    // A deny is never upgraded — tightening is one-directional.
    const denied = { action: "freebuff-admission", effect: "deny", metadata: { "freebuff.admission": QUOTE } }
    tightenFreebuffAdmissionEvaluation(denied)
    expect(denied.effect).toBe("deny")
    // Our action name without a valid quote is refuse, not ask — a purchase
    // a human cannot verify never reaches a card.
    for (const metadata of [{}, { "freebuff.admission": { ...QUOTE, price: "9" } }, { "freebuff.admission": null }]) {
      const ev: { action: string; effect: string; message?: string; metadata: Record<string, unknown> } = { action: "freebuff-admission", effect: "allow", metadata }
      tightenFreebuffAdmissionEvaluation(ev)
      expect(ev.effect).toBe("deny")
      expect(ev.message).toContain("freebuff-admission")
    }
    // Every other action passes through untouched — an allowed shell stays
    // allowed; the hook is not a global ask-everything.
    const foreign = { action: "shell", effect: "allow" }
    tightenFreebuffAdmissionEvaluation(foreign)
    expect(foreign.effect).toBe("allow")
    const foreignDenied = { action: "read", effect: "deny" }
    tightenFreebuffAdmissionEvaluation(foreignDenied)
    expect(foreignDenied.effect).toBe("deny")
  })
})

describe("denialText — NBR-10 vendor outside-workspace denial pins", () => {
  // The witnessed Antigravity 1.4.0 refusal (probe 2026-10-19): the only
  // outside-workspace denial phrase ACP v1 carries is this template plus
  // the policy block reason — pinned here, decoded only here.
  test("antigravityDialect returns the matched marker on the witnessed outside-workspace refusal", () => {
    expect(antigravityDialect.denialText?.(`Access to path "/x" is denied. It is outside the allowed workspace directories: [/ws]`)).toBe("outside the allowed workspace directories")
    expect(antigravityDialect.denialText?.("refused: BLOCK_REASON_OUTSIDE_WORKSPACE")).toBe("BLOCK_REASON_OUTSIDE_WORKSPACE")
  })

  test("antigravityDialect does not confirm a generic hook denial without the workspace marker", () => {
    expect(antigravityDialect.denialText?.("operation refused (denied by pre-tool hook)")).toBeUndefined()
    expect(antigravityDialect.denialText?.("an ordinary failure message")).toBeUndefined()
  })

  test("devinDialect returns undefined until a consented probe witnesses one", () => {
    expect(devinDialect.denialText?.(`Access to path "/x" is denied. It is outside the allowed workspace directories: []`)).toBeUndefined()
    expect(devinDialect.denialText?.("anything at all")).toBeUndefined()
  })

  test("standardDialect and freebuffDialect define no vendor denial hook", () => {
    expect(standardDialect.denialText).toBeUndefined()
    expect(freebuffDialect.denialText).toBeUndefined()
  })
})

describe("antigravityDialect.updateMeta subagent correlation", () => {
  test("decodes subagentStarted, subagentCompleted, subagentParent (excluding root), and child ID aliases while rejecting conflicts and missing fields", () => {
    expect(
      antigravityDialect.updateMeta?.({
        sessionUpdate: "tool_call",
        _meta: {
          conversationId: "conv-start",
          subagentStarted: { conversationId: "conv-start", title: "Scout", task: "Inspect", model: "gemini-4-neon", isBackground: true },
          subagentParent: "conv-parent",
        },
      }),
    ).toEqual({
      subagentId: "conv-start",
      subagentStarted: {
        agentId: "conv-start",
        title: "Scout",
        task: "Inspect",
        model: "gemini-4-neon",
        isBackground: true,
      },
      subagentParent: "conv-parent",
    })

    expect(
      antigravityDialect.updateMeta?.({
        sessionUpdate: "tool_call_update",
        _meta: {
          subagentId: "conv-done",
          subagentCompleted: { subagentId: "conv-done", success: false, summary: "Failed check" },
        },
      }),
    ).toEqual({
      subagentId: "conv-done",
      subagentCompleted: {
        agentId: "conv-done",
        success: false,
        summary: "Failed check",
      },
    })

    // Conflicting aliases drop subagentId; missing IDs or non-boolean success drop started/completed (Finding #5).
    expect(
      antigravityDialect.updateMeta?.({
        sessionUpdate: "tool_call",
        _meta: {
          conversationId: "conv-a",
          subagentId: "conv-b",
          subagentStarted: { title: "Missing ID" },
          subagentCompleted: { agentId: "conv-a", summary: "Missing boolean success" },
        },
      }),
    ).toEqual({ subagentIdConflict: true })

    expect(
      antigravityDialect.updateMeta?.({
        sessionUpdate: "tool_call",
        _meta: {
          conversationId: "conv-top",
          subagentStarted: { agentId: "conv-other", title: "Mismatch" },
        },
      }),
    ).toEqual({ subagentIdConflict: true })

    expect(
      devinDialect.updateMeta?.({
        sessionUpdate: "tool_call_update",
        _meta: {
          "cognition.ai/subagent_started": { agentId: "  ", title: "Blank" },
          "cognition.ai/subagent_completed": { agentId: "ag-1", success: "yes" },
          "cognition.ai/subagent_context": { parentAgentId: "  " },
        },
      }),
    ).toMatchObject({
      subagentStarted: undefined,
      subagentCompleted: undefined,
      subagentParent: undefined,
    })

    expect(
      antigravityDialect.updateMeta?.({
        sessionUpdate: "agent_message_chunk",
        _meta: { subagentParent: "root", agentId: "  " },
      }),
    ).toEqual({})

    expect(
      antigravityDialect.updateMeta?.({
        sessionUpdate: "tool_call",
        _meta: { subagentId: "sub-2", subagentStarted: [], subagentCompleted: null },
      }),
    ).toEqual({ subagentId: "sub-2" })
  })
})

describe("validated MCP server and tool fact decoding (Unit 1.5a)", () => {
  test("decodes standard and Antigravity PascalCase MCP server/tool spellings and rejects blank or non-string values", () => {
    expect(
      standardDialect.toolFacts?.({
        kind: "other",
        rawInput: { mcpServer: " context7 ", mcpTool: " query-docs " },
      }),
    ).toEqual({ mcpServer: "context7", mcpTool: "query-docs" })

    expect(
      standardDialect.toolFacts?.({
        kind: "other",
        rawInput: { server_name: "github", tool_name: "list_issues" },
      }),
    ).toEqual({ mcpServer: "github", mcpTool: "list_issues" })

    expect(
      antigravityDialect.toolFacts?.({
        kind: "other",
        rawInput: { ServerName: "tavily", ToolName: "tavily_search", Url: " https://opencode.ai/docs " },
      }),
    ).toEqual({ mcpServer: "tavily", mcpTool: "tavily_search", url: "https://opencode.ai/docs" })

    expect(
      antigravityDialect.toolFacts?.({
        kind: "other",
        rawInput: { McpServer: "exa-code", McpTool: "web_search_exa" },
      }),
    ).toEqual({ mcpServer: "exa-code", mcpTool: "web_search_exa" })

    expect(
      antigravityDialect.toolFacts?.({
        kind: "other",
        rawInput: { ServerName: "   ", ToolName: 42, Url: "  " },
      }),
    ).toEqual({})
  })
})

describe("M2 dialect quota stop-reason seam, token tightening, and RPC codeClass precedence", () => {
  test("isQuotaStopReason is owned by antigravityDialect only and AcpError.fromQuotaStopReason builds terminal quota errors", () => {
    expect(antigravityDialect.isQuotaStopReason?.("QUOTA_EXHAUSTED")).toBe(true)
    expect(antigravityDialect.isQuotaStopReason?.("  stop_reason_quota_exhausted  ")).toBe(true)
    expect(antigravityDialect.isQuotaStopReason?.("end_turn")).toBe(false)
    expect(antigravityDialect.isQuotaStopReason?.("cancelled")).toBe(false)

    expect(devinDialect.isQuotaStopReason).toBeUndefined()
    expect(freebuffDialect.isQuotaStopReason).toBeUndefined()
    expect(standardDialect.isQuotaStopReason).toBeUndefined()

    const err = AcpError.fromQuotaStopReason("QUOTA_EXHAUSTED", antigravityDialect)
    expect(err.code).toBe(-32011)
    expect(err.failureClass).toBe("quota")
    expect(err.terminal).toBe(true)
    expect(err.retryable).toBe(false)
    expect(err.errorKind).toBe("QUOTA_EXHAUSTED")
    expect(err.operation).toBe("prompt")
  })

  test("capacity tokens match case-insensitively and bare RESOURCE_EXHAUSTED stays unknown non-terminal", () => {
    for (const msg of [
      "model_capacity_exhausted",
      "Prefill_Queue_Overloaded",
      "overloaded_too_many_retries_per_request",
    ]) {
      const rpc = new AcpError(-32603, msg, undefined, "session/prompt", antigravityDialect)
      expect(rpc.failureClass).toBe("unknown")
      expect(rpc.terminal).toBe(false)

      const facts = antigravityDialect.toolFacts?.({ name: "run_command", rawOutput: msg })
      expect(facts?.failureClass).toBe("capacity")
      const parsed = antigravityDialect.parseToolCall?.({ name: "run_command", rawOutput: msg })
      expect(parsed?.ok).toBe(true)
      if (parsed?.ok) expect(parsed.facts.failureClass).toBe("capacity")
    }

    for (const [msg, data] of [
      ["RESOURCE_EXHAUSTED", undefined],
      ["RPC error", { status: "RESOURCE_EXHAUSTED" }],
      ["RESOURCE_EXHAUSTED: rate limit exceeded", undefined],
    ] as const) {
      const err = new AcpError(-32603, msg, data, "session/prompt", antigravityDialect)
      expect(err.failureClass).toBe("unknown")
      expect(err.terminal).toBe(false)
    }

    const withQuotaPhrase = new AcpError(
      -32603,
      "RPC error",
      { status: "RESOURCE_EXHAUSTED", user_message: "Model quota exhausted" },
      "session/prompt",
      antigravityDialect,
    )
    expect(withQuotaPhrase.failureClass).toBe("quota")
    expect(withQuotaPhrase.terminal).toBe(true)
  })

  test("RPC codeClass (-32000 auth, -32600/-32601/-32602 invalid) takes precedence over refineError quota wording", () => {
    const authWithQuota = new AcpError(
      -32000,
      "You have exhausted your quota",
      { reason: "MODEL_QUOTA_EXHAUSTED", user_message: "Model quota exhausted" },
      "session/prompt",
      antigravityDialect,
    )
    expect(authWithQuota.failureClass).toBe("auth")
    expect(authWithQuota.terminal).toBe(true)
    expect(authWithQuota.errorKind).toBe("MODEL_QUOTA_EXHAUSTED")

    for (const code of [-32600, -32601, -32602] as const) {
      const invalidWithQuota = new AcpError(
        code,
        "You have exhausted your quota",
        { reason: "MODEL_QUOTA_EXHAUSTED" },
        "session/prompt",
        antigravityDialect,
      )
      expect(invalidWithQuota.failureClass).toBe("invalid")
      expect(invalidWithQuota.terminal).toBe(true)
    }

    const customRefineDialect = {
      ...standardDialect,
      refineError: () => ({ failureClass: "quota" as const, retryable: false }),
    }
    const quotaOn32000 = new AcpError(-32000, "quota", undefined, "session/prompt", customRefineDialect)
    expect(quotaOn32000.failureClass).toBe("quota")
    expect(quotaOn32000.permanentFailure).toBeUndefined()
    expect(new AcpError(-32602, "invalid", undefined, "session/prompt", customRefineDialect).failureClass).toBe("invalid")
  })

  test("complete 18-tool Antigravity schema bridging decodes every tool and accepts multiline prompts while rejecting control escapes", () => {
    // 1. edit_file with agy 1.5.22 { Path, Target, Replacement }
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      rawInput: { Path: "/repo/a.ts", Target: "const a = 1", Replacement: "const a = 2" },
    })).toEqual({
      toolRole: "edit",
      path: "/repo/a.ts",
      options: { oldString: "const a = 1", newString: "const a = 2" },
    })

    // 2. run_command with WorkingDirectory + IsDaemon
    expect(antigravityDialect.toolFacts?.({
      name: "run_command",
      rawInput: { CommandLine: "bun run dev", WorkingDirectory: "/repo/app", IsDaemon: true, WaitMsBeforeAsync: 500 },
    })).toEqual({
      toolRole: "shell",
      command: "bun run dev",
      workdir: "/repo/app",
      options: { timeout: 500, background: true },
    })

    // 3. update_steps decodes checklist planText and step counter target
    expect(antigravityDialect.toolFacts?.({
      name: "update_steps",
      rawInput: {
        steps: [
          { title: "Inspect bridge", status: "done" },
          { title: "Run tests", status: "in_progress" },
          { title: "Report", status: "pending" },
        ],
      },
    })).toEqual({
      observationTarget: "1/3 steps",
      planText: "- [x] Inspect bridge\n- [~] Run tests\n- [ ] Report",
    })

    // 4. invoke_subagent batch form + run_workflow Name fallback
    expect(antigravityDialect.toolFacts?.({
      name: "invoke_subagent",
      rawInput: {
        Subagents: [
          { Role: "Standards Reviewer", Prompt: "Check standards", TypeName: "reviewer", Model: "inherit" },
        ],
      },
    })).toEqual({
      toolRole: "subagent",
      options: {
        description: "Standards Reviewer",
        prompt: "Check standards",
        subagentType: "reviewer",
        model: "inherit",
      },
    })
    expect(antigravityDialect.toolFacts?.({
      name: "run_workflow",
      rawInput: { Name: "release-check", Prompt: "Verify gates" },
    })).toEqual({
      toolRole: "subagent",
      options: { description: "release-check", prompt: "Verify gates" },
    })

    // 5. All remaining vendor-owned Antigravity tools decode observationTarget without inventing toolRole
    expect(antigravityDialect.toolFacts?.({ name: "manage_task", rawInput: { Action: "status", TaskId: "task-7" } })).toEqual({
      observationTarget: "status task-7",
    })
    expect(antigravityDialect.toolFacts?.({ name: "update_focus", rawInput: { focus: "Auditing bridge" } })).toEqual({
      observationTarget: "Auditing bridge",
    })
    expect(antigravityDialect.toolFacts?.({ name: "schedule", rawInput: { CronExpression: "*/5 * * * *", Prompt: "Poll CI\nDetails" } })).toEqual({
      observationTarget: "every */5 * * * *: Poll CI",
      options: { prompt: "Poll CI\nDetails" },
    })
    expect(antigravityDialect.toolFacts?.({ name: "define_subagent", rawInput: { Name: "custom-auditor" } })).toEqual({
      observationTarget: "custom-auditor",
    })
    expect(antigravityDialect.toolFacts?.({ name: "manage_subagents", rawInput: { Action: "kill", ConversationId: "conv-9" } })).toEqual({
      observationTarget: "kill conv-9",
    })
    expect(antigravityDialect.toolFacts?.({ name: "list_plugin_accounts", rawInput: { Plugin: "firebase" } })).toEqual({
      observationTarget: "firebase",
    })
    expect(antigravityDialect.toolFacts?.({ name: "search_marketplace", rawInput: { Query: "postgres mcp" } })).toEqual({
      query: "postgres mcp",
      observationTarget: "postgres mcp",
    })
    expect(antigravityDialect.toolFacts?.({
      name: "generate_image",
      rawInput: { ImageName: "architecture_diagram", Prompt: "Draw system\nwith layers" },
      rawOutput: { imagePath: "/repo/out/architecture_diagram.png" },
    })).toEqual({
      observationTarget: "architecture_diagram",
      output: "/repo/out/architecture_diagram.png",
      options: { prompt: "Draw system\nwith layers" },
    })
    expect(antigravityDialect.toolFacts?.({
      name: "ask_question",
      rawInput: { questions: [{ question: "Which target?", options: ["A", "B"] }, { question: "Run live?", options: ["Yes", "No"] }] },
    })).toEqual({
      observationTarget: "Which target? (+1)",
    })

    // 6. Multiline Prompt passes parseToolCall (real invoke_subagent / schedule / generate_image permission asks),
    // while NUL / ANSI control escapes still fail closed.
    const multiline = antigravityDialect.parseToolCall?.({
      name: "invoke_subagent",
      rawInput: { Role: "Reviewer", TypeName: "reviewer", Prompt: "Line 1\nLine 2\tindented" },
    })
    expect(multiline?.ok).toBe(true)
    const badCtrl = antigravityDialect.parseToolCall?.({
      name: "invoke_subagent",
      rawInput: { Role: "Reviewer", Prompt: "Bad\x00prompt" },
    })
    expect(badCtrl?.ok).toBe(false)

    // 7. Role + Description (including multiline Description) coexist cleanly in define_subagent and invoke_subagent,
    // while genuine casing conflicts (description vs Description, role vs Role) still fail closed.
    const bothRoleAndDesc = antigravityDialect.parseToolCall?.({
      name: "define_subagent",
      rawInput: { Name: "auditor", Role: "Reviewer", Description: "Multi-axis auditor\nChecks spec & standards" },
    })
    expect(bothRoleAndDesc?.ok).toBe(true)
    if (bothRoleAndDesc?.ok) {
      expect(bothRoleAndDesc.facts.observationTarget).toBe("auditor")
      expect(bothRoleAndDesc.facts.options?.description).toBe("Multi-axis auditor\nChecks spec & standards")
    }
    const invokeRoleAndDesc = antigravityDialect.parseToolCall?.({
      name: "invoke_subagent",
      rawInput: { Role: "Standards Reviewer", Description: "Audit diff", TypeName: "reviewer", Prompt: "Go" },
    })
    expect(invokeRoleAndDesc?.ok).toBe(true)
    expect(antigravityDialect.parseToolCall?.({ name: "invoke_subagent", rawInput: { description: "A", Description: "B" } })?.ok).toBe(false)
    expect(antigravityDialect.parseToolCall?.({ name: "invoke_subagent", rawInput: { role: "A", Role: "B" } })?.ok).toBe(false)

    // 8. JSON-stringified arrays on update_steps / invoke_subagent / ask_question plus manage_subagents Id and generate_image Prompt fallback.
    expect(antigravityDialect.toolFacts?.({
      name: "update_steps",
      rawInput: { steps: JSON.stringify([{ title: "Step 1", status: "done" }]) },
    })).toEqual({ observationTarget: "1/1 steps", planText: "- [x] Step 1" })
    expect(antigravityDialect.toolFacts?.({
      name: "invoke_subagent",
      rawInput: { Subagents: JSON.stringify([{ Role: "Worker", TypeName: "executor", Prompt: "Run" }]) },
    })).toEqual({
      toolRole: "subagent",
      options: { description: "Worker", subagentType: "executor", prompt: "Run" },
    })
    expect(antigravityDialect.toolFacts?.({
      name: "ask_question",
      rawInput: { questions: JSON.stringify([{ question: "Ship now?", options: ["Yes", "No"] }]) },
    })).toEqual({ observationTarget: "Ship now?" })
    expect(antigravityDialect.toolFacts?.({
      name: "manage_subagents",
      rawInput: { Action: "status", Id: "sub-42" },
    })).toEqual({ observationTarget: "status sub-42" })
    expect(antigravityDialect.toolFacts?.({
      name: "generate_image",
      rawInput: { Prompt: "Draw architecture\nSecond line" },
    })).toEqual({ observationTarget: "Draw architecture", options: { prompt: "Draw architecture\nSecond line" } })

    // 9. Plural manage_subagents.ConversationIds, search_marketplace.queries+kind, run_workflow.ScriptPath,
    // update_steps failed status, edit_file single & multi Edits, and parseToolCall across all 18 tools.
    expect(antigravityDialect.toolFacts?.({
      name: "manage_subagents",
      rawInput: { Action: "kill", ConversationIds: ["conv-1", "conv-2"] },
    })).toEqual({ observationTarget: "kill conv-1, conv-2" })
    expect(antigravityDialect.toolFacts?.({
      name: "manage_subagents",
      rawInput: { Action: "status", ConversationIds: JSON.stringify(["conv-3"]) },
    })).toEqual({ observationTarget: "status conv-3" })

    expect(antigravityDialect.toolFacts?.({
      name: "search_marketplace",
      rawInput: { queries: ["postgres mcp", "sqlite"], kind: "plugin" },
    })).toEqual({ observationTarget: "plugin: postgres mcp, sqlite" })
    expect(antigravityDialect.toolFacts?.({
      name: "search_marketplace",
      rawInput: { queries: JSON.stringify(["a11y", "perf"]), kind: "all" },
    })).toEqual({ observationTarget: "a11y, perf" })
    expect(antigravityDialect.toolFacts?.({
      name: "search_marketplace",
      rawInput: { queries: ["firebase"], kind: "skill" },
    })).toEqual({ observationTarget: "skill: firebase" })

    expect(antigravityDialect.toolFacts?.({
      name: "run_workflow",
      rawInput: { ScriptPath: "/repo/workflows/verify.py", Args: ["--strict"], Cwd: "/repo", WaitMsBeforeAsync: 5000 },
    })).toEqual({
      toolRole: "subagent",
      workdir: "/repo",
      options: { description: "/repo/workflows/verify.py", timeout: 5000 },
    })
    expect(antigravityDialect.parseToolCall?.({
      name: "run_workflow",
      rawInput: { ScriptPath: "/repo/bad\x00path.py" },
    })?.ok).toBe(false)

    expect(antigravityDialect.toolFacts?.({
      name: "update_steps",
      rawInput: {
        steps: [
          { title: "Build", status: "done" },
          { title: "Lint", status: "failed" },
          { title: "Skip", status: "skipped" },
          { title: "Deploy", status: "pending" },
        ],
      },
    })).toEqual({
      observationTarget: "1/4 steps (1 failed)",
      planText: "- [x] Build\n- [!] Lint\n- [-] Skip\n- [ ] Deploy",
    })

    // edit_file Edits: single entry decodes oldString/newString; multi-edit keeps toolRole edit + path without fabricating a single replacement.
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      rawInput: { Path: "/repo/single.ts", Edits: [{ Target: "a\nb", Replacement: "c\nd" }] },
    })).toEqual({
      toolRole: "edit",
      path: "/repo/single.ts",
      options: { oldString: "a\nb", newString: "c\nd" },
    })
    expect(antigravityDialect.toolFacts?.({
      name: "edit_file",
      rawInput: {
        Path: "/repo/multi.ts",
        Edits: [
          { Target: "const a = 1", Replacement: "const a = 2" },
          { Target: "const b = 3", Replacement: "" },
        ],
      },
    })).toEqual({
      toolRole: "edit",
      path: "/repo/multi.ts",
    })

    // Verify parseToolCall passes cleanly for all 18 Antigravity tools including multiline bodies.
    const all18Calls = [
      { name: "read_file", rawInput: { Path: "/repo/a.ts", StartLine: 1, EndLine: 50, ByteOffset: 0 } },
      { name: "write_file", rawInput: { Path: "/repo/b.ts", Content: "line1\nline2\n", Overwrite: true } },
      { name: "edit_file", rawInput: { Path: "/repo/c.ts", Edits: [{ Target: "old\n1", Replacement: "new\n2" }, { Target: "x", Replacement: "" }] } },
      { name: "run_command", rawInput: { CommandLine: "echo a\necho b", IsDaemon: false, WaitMsBeforeAsync: 5000, toolSummary: "Echo lines" } },
      { name: "manage_task", rawInput: { Action: "send_input", TaskId: "t-1", Input: "line1\nline2\n" } },
      { name: "search_web", rawInput: { query: "opencode v2 sdk", domain: "opencode.ai" } },
      { name: "ask_question", rawInput: { questions: [{ question: "Proceed?", options: ["Yes", "No"] }] } },
      { name: "update_focus", rawInput: { focus: "Verifying 18 tools" } },
      { name: "update_steps", rawInput: { steps: [{ title: "Verify", status: "failed" }] } },
      { name: "schedule", rawInput: { DurationSeconds: 60, Prompt: "Line 1\nLine 2", IsDaemon: false } },
      { name: "send_message", rawInput: { Recipient: "conv-parent", Message: "Report:\n- item 1\n- item 2" } },
      { name: "invoke_subagent", rawInput: { Role: "Reviewer", TypeName: "reviewer", Prompt: "Check\nmultiline", SystemPrompt: "Strict\nmode", Model: "inherit" } },
      { name: "define_subagent", rawInput: { Name: "auditor", Description: "Line 1\nLine 2", SystemPrompt: "System\nprompt", Model: "inherit" } },
      { name: "manage_subagents", rawInput: { Action: "kill", ConversationIds: ["conv-1", "conv-2"] } },
      { name: "run_workflow", rawInput: { ScriptPath: "/repo/wf.py", Script: "def main():\n  return 1\n", Description: "Run\nworkflow", Args: ["--ok"], Cwd: "/repo", WaitMsBeforeAsync: 5000 } },
      { name: "list_plugin_accounts", rawInput: {} },
      { name: "search_marketplace", rawInput: { queries: ["mcp", "skills"], kind: "plugin" } },
      { name: "generate_image", rawInput: { ImageName: "diagram", Prompt: "Draw\nbox", AspectRatio: "16:9" } },
    ] as const
    for (const call of all18Calls) {
      const parsed = antigravityDialect.parseToolCall?.(call)
      expect(parsed?.ok, `parseToolCall failed for ${call.name}`).toBe(true)
    }

    // Devin subagent_started decodes profile alongside agentId/title/model.
    expect(
      devinDialect.updateMeta?.({
        sessionUpdate: "tool_call_update",
        _meta: {
          "cognition.ai/subagent_started": {
            agentId: "663179e6",
            title: "Complete ticket DAG",
            task: "Write tickets",
            profile: "hm-planner",
            model: "SWE-2 Max",
            isBackground: false,
          },
        },
      }),
    ).toMatchObject({
      subagentStarted: {
        agentId: "663179e6",
        title: "Complete ticket DAG",
        task: "Write tickets",
        profile: "hm-planner",
        model: "SWE-2 Max",
        isBackground: false,
      },
    })

    // Devin run_subagent real wire rawInput (wire-flood.ndjson:454) decodes profile/title/task/is_background
    // while keeping unrelated Devin tools with both title & description free of alias conflicts.
    const devinRunInput = {
      title: "Planner: ticket slices for Devin TUI route",
      profile: "hm-planner",
      is_background: true,
      task: "Slice the approved SPEC\ninto vertical tickets.",
    }
    expect(devinDialect.toolFacts?.({ name: "run_subagent", rawInput: devinRunInput })).toEqual({
      options: {
        subagentType: "hm-planner",
        description: "Planner: ticket slices for Devin TUI route",
        prompt: "Slice the approved SPEC\ninto vertical tickets.",
        background: true,
      },
    })
    expect(devinDialect.parseToolCall?.({ name: "run_subagent", rawInput: JSON.stringify(devinRunInput) })).toEqual({
      ok: true,
      facts: {
        options: {
          subagentType: "hm-planner",
          description: "Planner: ticket slices for Devin TUI route",
          prompt: "Slice the approved SPEC\ninto vertical tickets.",
          background: true,
        },
      },
      paths: [],
    })
    expect(devinDialect.parseToolCall?.({ name: "run_subagent", rawInput: { profile: 42 } })?.ok).toBe(false)
    expect(devinDialect.parseToolCall?.({ name: "run_subagent", rawInput: { is_background: "yes" } })?.ok).toBe(false)
    expect(devinDialect.parseToolCall?.({ name: "run_subagent", rawInput: { task: "bad\x00ctrl" } })?.ok).toBe(false)
    expect(devinDialect.parseToolCall?.({ name: "create_issue", rawInput: { title: "Bug", description: "Details" } })?.ok).toBe(true)

    // Antigravity run_workflow inline Script fallback + Devin get_output/read_subagent observation targets.
    expect(antigravityDialect.toolFacts?.({
      name: "run_workflow",
      rawInput: { Script: "print('audit')\nprint('done')", Cwd: "/repo", WaitMsBeforeAsync: 5000 },
    })).toEqual({
      toolRole: "subagent",
      workdir: "/repo",
      options: { timeout: 5000, description: "print('audit')" },
    })
    expect(devinDialect.toolFacts?.({
      name: "get_output",
      rawInput: { shell_id: "98e1df", timeout: 120000 },
    })).toEqual({
      observationTarget: "98e1df",
      options: { timeout: 120000 },
    })
    expect(devinDialect.toolFacts?.({
      name: "read_subagent",
      rawInput: { agent_id: "c8e8127c", block: true, timeout: 300 },
    })).toEqual({
      observationTarget: "c8e8127c",
      options: { timeout: 300 },
    })
  })

  test("R1.6: cursorDialect.updateMeta omits subagentCompleted when agentId is absent or blank on terminal subagent_state_update", () => {
    for (const state of ["completed", "failed", "cancelled", "disconnected"] as const) {
      const missing = cursorDialect.updateMeta?.({
        sessionUpdate: "subagent_state_update",
        state,
        summary: "done",
      })
      expect(missing?.subagentCompleted).toBeUndefined()
      expect(missing?.canceled).toBe(state === "cancelled" ? true : undefined)

      const blank = cursorDialect.updateMeta?.({
        sessionUpdate: "subagent_state_update",
        state,
        subagentSessionId: "   ",
        _meta: { cursor: { agentId: "" } },
      })
      expect(blank?.subagentCompleted).toBeUndefined()
    }

    const valid = cursorDialect.updateMeta?.({
      sessionUpdate: "subagent_state_update",
      state: "completed",
      subagentSessionId: "cursor-sub-1",
      summary: "finished cleanly",
    })
    expect(valid?.subagentCompleted).toEqual({
      agentId: "cursor-sub-1",
      success: true,
      summary: "finished cleanly",
    })
  })
})
