import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, AcpError, type AcpEvents, type AcpJsonObject } from "../src/acp"
import { asRecord, wireSystemPromptFor } from "../src/acp-types"
import { parseInitializeResult } from "../src/acp-frames"
import { decodeConfigOptionsResponse, findCatalogFacet, learnSessionCatalog, parseCatalogEvidence } from "../src/acp-session-catalog"
import { executeConfigOptionWrite } from "../src/acp-session-writes"
import { buildScopedCatalogEvidence, extractSessionCatalog } from "../src/core/discovery"
import { sessionAuthVerifiedFor, normalizeObservedModelContextLimits } from "../src/core/discovery-helpers"
import { classifyRowScope } from "../src/core/catalog-evidence"
import { INTERACTIVE_ASK_CLASSES, evaluateAskingCoverageSupport, isRejectedAskingMode, permissionModesFor } from "../src/core/harness-permission-config"
import { selectPermissionMode } from "../src/core/mode-policy"
import { decideScopeAdmission, foreignPermissionFloor, withAskingModeCoverage, withDenyOnlyModeCoverage } from "../src/core/permission-policy"
import { createCatalogPublisher } from "../src/delegation/catalog-publish"
import { projectCatalogToProviderModels } from "../src/acp-session-projection"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile, resolveProfileMode } from "../src/harness-profile"
import { resolveLaunch } from "../src/launch-resolution"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { executeProfileSignOut } from "../src/opencode/oauth-signout"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { NATIVE_DELEGATION_KIND_HEADER, createNativeDelegationDriver, readSessionBindingDocument, type NativeDelegationStore } from "../src/opencode/provider-adapter"
import { claudeAcpDialect, cursorDialect, decodeAuthStatusNotification, decodeModelContextLimits, devinDialect } from "../src/wire-dialect"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { ACP_V2_68_LIVE_HANDSHAKES as FIXTURES } from "./fixtures/acp-v2-68-live-handshakes"

const CLAUDE_BIN = { path: "/opt/bin/claude-acp", version: "0.118.1" }
const ROOT = join(import.meta.dir, "..")
const IS_PRIVATE_CHECKOUT = existsSync(join(ROOT, ".publicignore"))
const tmpDirs: string[] = []
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const scratchDir = (prefix = "acp-v2-68-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
const decodedOptions = (harness: keyof typeof FIXTURES) => {
  const decoded = decodeConfigOptionsResponse({ configOptions: FIXTURES[harness].sessionNew.configOptions })
  if (decoded.kind !== "options") throw new Error(`fixture configOptions failed strict decode: ${decoded.kind}`)
  return decoded.configOptions
}
const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>()
  return { data, get: async (key) => data.get(key), set: async (key, value) => { data.set(key, value) }, remove: async (key) => { data.delete(key) } }
}
const collectParts = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}
const errorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : [])).join("\n")

const claudeEvidence = (epoch: number, models: readonly string[], accountId = "default", binary = CLAUDE_BIN) => parseCatalogEvidence({
  v: 1,
  harness: "claude-acp",
  acpBinary: binary,
  authEpoch: epoch,
  accountId,
  cwd: "/workspace/sample",
  observedAt: "2026-12-21T00:00:00.000Z",
  models,
  currentModel: models[0],
  updates: [{
    source: "session/new",
    observedAt: "2026-12-21T00:00:00.000Z",
    foreignSessionID: "sess_claude-acp_01",
    harness: "claude-acp",
    acpBinary: binary,
    authEpoch: epoch,
    accountId,
    cwd: "/workspace/sample",
    model: { choices: [...models], current: models[0] },
    ...(models.includes("haiku") ? { modelContextLimits: [{ model: "haiku", tokens: 200000 }] } : {}),
  }],
})

describe("ACP-V2-68 sanitized 4-harness fixture guard", () => {
  const personalPathPattern = /\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2}/i
  test("embedded fixtures carry zero real home paths, credential patterns, or private planning dependencies", () => {
    const serialized = JSON.stringify(FIXTURES)
    expect(personalPathPattern.test(JSON.stringify({ path: "/Users/alice/project" }))).toBe(true)
    expect(personalPathPattern.test(JSON.stringify({ path: "/home/alice/project" }))).toBe(true)
    expect(personalPathPattern.test(JSON.stringify({ path: "C:\\Users\\alice\\project" }))).toBe(true)
    expect(personalPathPattern.test("C:\\Users\\alice\\project")).toBe(true)
    expect(personalPathPattern.test(JSON.stringify({ path: "/workspace/sample" }))).toBe(false)
    expect(serialized).not.toMatch(personalPathPattern)
    expect(serialized).not.toMatch(/\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/i)
    expect(serialized).not.toMatch(/"(?:authorization|cookie|set-cookie)"\s*:/i)
    for (const key of ["devin", "cursor", "claude-acp", "github-copilot"] as const) {
      const entry = FIXTURES[key]
      expect(entry.outcome).toBe("observed")
      expect(entry.promptFramesSent).toBe(0)
      expect(entry.sentMethods).toEqual(["initialize", "session/new", "session/close"])
      if (key === "devin" || key === "cursor") expect(JSON.stringify(entry)).toContain("/workspace/sample")
      expect(JSON.stringify(entry)).not.toContain(".planning")
    }
    expect(FIXTURES.devin.binary).toBe("/opt/bin/devin")
    expect(FIXTURES.cursor.binary).toBe("/opt/bin/cursor")
    expect(FIXTURES["claude-acp"].binary).toBe("/opt/bin/claude-acp")
    expect(FIXTURES["github-copilot"].binary).toBe("/opt/bin/github-copilot")
  })
})

test.skipIf(!IS_PRIVATE_CHECKOUT)("private baseline tracks optional Cursor/Grok and Copilot artifacts at the captured versions", () => {
  const parsed: unknown = JSON.parse(readFileSync(join(ROOT, "scripts", "development-baseline.json"), "utf8"))
  const manifest = asRecord(parsed)
  const optional = asRecord(manifest?.["optionalArtifacts"])
  expect(asRecord(optional?.["cursor"])?.["version"]).toBe(FIXTURES.cursor.detectedVersion)
  expect(asRecord(optional?.["copilot"])?.["version"]).toBe(FIXTURES["github-copilot"].detectedVersion)
  expect(asRecord(optional?.["cursor"])?.["line"]).toBe("cursor-grok-agent-host")
  expect(asRecord(optional?.["copilot"])?.["line"]).toBe("github-copilot-cli")
})

describe("ACP-V2-68 Devin 3000.17.27 live contracts", () => {
  test("live snapshot decodes [mode, model] only with real modes, preserved meta/description, and zero synthetic effort variants", () => {
    const devin = FIXTURES.devin
    const options = decodedOptions("devin")
    expect(options.map((option) => option.id)).toEqual(["mode", "model"])
    expect(findCatalogFacet(options, "effort", devinProfile)).toBeUndefined()
    const modeOptions = options.find((option) => option.id === "mode")
    expect(modeOptions?.options?.map((choice) => choice.value)).toEqual(["accept-edits", "smart", "ask", "plan", "bypass"])
    expect(devin.sessionNew.modes.availableModes.map((mode) => mode.id)).toEqual(["accept-edits", "smart", "ask", "plan", "bypass"])
    expect(devin.sessionNew.modes.availableModes.map((mode) => mode.name)).toEqual(["Code", "Smart", "Ask", "Plan", "Bypass Permissions"])
    const model = options.find((option) => option.id === "model")
    const supportsImages = DEVIN_WIRE.meta.supportsImages
    expect(model?.description).toBe("AI model to use")
    expect(model?.options).toEqual([
      { value: "swe-2-flash-medium", name: "SWE-2 Flash Medium", _meta: { [supportsImages]: false } },
      { value: "swe-1-6-slow", name: "SWE-1.6 Slow", _meta: { [supportsImages]: true } },
    ])
    expect(model?.options?.[0]?._meta).toEqual({ [supportsImages]: false })
    expect(model?.options?.[1]?._meta).toEqual({ [supportsImages]: true })
    const catalog = learnSessionCatalog({ configOptions: options, modes: devin.sessionNew.modes }, devinProfile)
    expect(catalog.thinking).toBeUndefined()
    const snapshot = extractSessionCatalog({
      sessionId: devin.sessionNew.sessionId,
      configOptions: options,
      modes: devin.sessionNew.modes,
    }, "2026-12-21T00:00:00.000Z", devinProfile)
    expect(snapshot.thinking).toEqual([])
    const evidence = buildScopedCatalogEvidence({
      harness: "devin",
      acpBinary: { path: "/opt/bin/devin", version: "3000.17.27" },
      authEpoch: 0,
      cwd: "/workspace/sample",
      catalog: snapshot,
    })
    const projected = projectCatalogToProviderModels(devinProfile, "provider-catalog", evidence)
    expect(Object.keys(projected.models).sort()).toEqual(["nd-delegate", "swe-1-6-slow", "swe-2-flash-medium"])
    expect(projected.models["swe-2-flash-medium"]?.variants).toEqual([])
    expect(projected.models["swe-1-6-slow"]?.variants).toEqual([])
    expect(projected.models["swe-2-flash-medium"]?.availableEffortVariants).toEqual([])
  })

  test("any ask class fails closed with typed reason naming live modes; read-only Q&A ask admits only through read-only-mode coverage", async () => {
    const devinMeta = devinProfile.permissionMetadata!
    expect(devinMeta.readOnlyQaModes).toEqual([])
    expect(devinMeta.askingPosture).toEqual({
      kind: "none",
      reason: "devin-acp-lacks-edit-asking-mode",
      readOnlyQa: {
        modes: ["ask"],
        coveredDenyClasses: ["edit", "shell"],
        requiresLiveModeVerification: true,
      },
    })
    expect(devinProfile.askingMode).toBeUndefined()
    expect(devinProfile.askingModes).toBeUndefined()
    expect(devinMeta.delegatedModes).toEqual(["accept-edits", "smart", "bypass"])
    const selectDevin = (
      intent: { readonly posture: "resolved"; readonly agent: string },
      editRule: "allow" | "ask" | "deny",
      admittedRestrictions: ReadonlyMap<string, { readonly hasDeny: boolean; readonly hasAsk: boolean }>,
      explicitRestrictions = admittedRestrictions,
    ) => selectPermissionMode({
      harness: devinProfile.id,
      metadata: devinMeta,
      delegatedMode: devinProfile.delegatedMode,
      delegatedModes: devinProfile.delegatedModes,
      planMode: devinProfile.planMode,
      planModes: devinProfile.planModes,
      intent,
      admittedRestrictions,
      explicitRestrictions,
      editRule,
      permissionMediationAvailable: true,
      planCapacityAvailable: true,
    })
    expect(selectDevin({ posture: "resolved", agent: "build" }, "allow", new Map()))
      .toEqual({ kind: "delegated", mode: "accept-edits", modeCandidates: ["accept-edits", "smart", "bypass"], regime: "delegated" })
    expect(selectDevin({ posture: "resolved", agent: "build" }, "ask", new Map([["edit", { hasDeny: false, hasAsk: true }]])))
      .toEqual({ kind: "refuse", category: "no-asking-mode", reason: "devin-acp-lacks-edit-asking-mode", offending: ["edit"] })
    expect(selectDevin({ posture: "resolved", agent: "build" }, "allow", new Map([["shell", { hasDeny: false, hasAsk: true }]])))
      .toEqual({ kind: "refuse", category: "no-asking-mode", reason: "devin-acp-lacks-edit-asking-mode", offending: ["shell"] })
    const qaSelection = selectDevin(
      { posture: "resolved", agent: "reader" },
      "deny",
      new Map([["edit", { hasDeny: true, hasAsk: false }], ["shell", { hasDeny: true, hasAsk: false }]]),
    )
    expect(qaSelection).toEqual({
      kind: "read-only-mode",
      mode: "ask",
      modeCandidates: ["ask"],
      regime: "delegated",
      coveredDenyClasses: ["edit", "shell"],
      requiresLiveModeVerification: true,
    })
    expect(isRejectedAskingMode("ask", devinMeta)).toBe(true)
    expect(evaluateAskingCoverageSupport({
      harness: "devin",
      metadata: devinMeta,
      mode: "plan",
      permissionMediationAvailable: true,
      availableModeIds: ["accept-edits", "smart", "ask", "plan", "bypass"],
    })).toMatchObject({ kind: "unsupported", reason: "devin-acp-lacks-edit-asking-mode" })
    const empty = { channels: [] }
    expect(withAskingModeCoverage(empty, { harness: "devin", metadata: devinMeta, mode: "ask", availableModeIds: ["ask"] })).toEqual(empty)
    expect(withAskingModeCoverage(empty, { harness: "devin", metadata: devinMeta, mode: "plan", availableModeIds: ["plan"] })).toEqual(empty)

    const readOnly = withDenyOnlyModeCoverage(undefined, { harness: "devin", selection: qaSelection, metadata: devinMeta })
    expect(readOnly?.channels).toEqual([
      expect.objectContaining({
        id: "read-only-mode",
        actions: ["edit", "shell"],
        denyInterception: true,
        denyActions: ["edit", "shell"],
      }),
    ])
    expect(readOnly?.channels[0]?.askMediation).toBeUndefined()
    expect(
      withDenyOnlyModeCoverage(undefined, {
        harness: "devin",
        selection: { kind: "delegated", mode: "accept-edits", modeCandidates: ["accept-edits"], regime: "delegated" },
        metadata: devinMeta,
      }),
    ).toBeUndefined()
    expect(
      withDenyOnlyModeCoverage(undefined, {
        harness: "devin",
        selection: {
          kind: "read-only-mode",
          mode: "ask",
          modeCandidates: ["ask"],
          regime: "delegated",
          coveredDenyClasses: ["edit", "webfetch"],
          requiresLiveModeVerification: true,
        },
        metadata: devinMeta,
      }),
    ).toBeUndefined()
    const floor = foreignPermissionFloor("/workspace/sample", "darwin")
    const readOnlyVerdict = decideScopeAdmission({
      floor,
      harness: "devin",
      delegatedMode: "ask",
      scope: {
        kind: "resolved",
        agent: "reader",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
        ],
        complete: true,
      },
      frozen: undefined,
      coverage: readOnly,
    })
    expect(readOnlyVerdict.kind).toBe("admit")

    // End-to-end driver seam: refusal message names Devin's live modes, and the
    // hard-denied read-only role asserts live mode "ask" and persists read-only-mode coverage.
    const store = memoryStore()
    const spawnCalls: string[] = []
    const prompts: string[] = []
    const modeWrites: string[] = []
    let events: AcpEvents | undefined
    const makeDriver = (rules: readonly { action: string; resource: string; effect: "allow" | "deny" | "ask" }[], agent: string) =>
      createNativeDelegationDriver({
        profile: devinProfile,
        cwd: "/workspace/sample",
        storage: store,
        sessionParentage: rootParentage,
        roleScope: async () => ({ kind: "resolved", agent, rules, complete: true }),
        spawnEngine: async (input) => {
          events = input.events
          return {
            alive: true,
            newSession: async () => {
              spawnCalls.push("session/new")
              return {
                sessionId: "sess_devin_01",
                modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
              }
            },
            loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] } }),
            prompt: async (sessionId: string) => { prompts.push(sessionId); return { stopReason: "end_turn", text: "ok", thoughts: "" } },
            cancel: async () => {},
            setMode: async (_sessionId: string, modeId: string) => { modeWrites.push(modeId); return {} },
            setConfigOption: async () => ({}),
            close: async () => {},
          }
        },
      })
    const readOnlyStore = memoryStore()
    const readOnlyDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/workspace/sample",
      storage: readOnlyStore,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "reader",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
      spawnEngine: async (input) => {
        events = input.events
        return {
          alive: true,
          newSession: async () => {
            spawnCalls.push("session/new")
            return {
              sessionId: "sess_devin_01",
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
            }
          },
          loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] } }),
          prompt: async (sessionId: string) => { prompts.push(sessionId); return { stopReason: "end_turn", text: "ok", thoughts: "" } },
          cancel: async () => {},
          setMode: async (_sessionId: string, modeId: string) => { modeWrites.push(modeId); return {} },
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    const refusalDriver = makeDriver([
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "ask" },
    ], "build")
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "check status" }] }]
    const refusalParts = await collectParts((await refusalDriver.doStream({
      prompt,
      headers: { "x-opencode-session-id": "ses_devin_refuse", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds("devin").providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    expect(errorText(refusalParts)).toContain("devin-acp-lacks-edit-asking-mode")
    expect(errorText(refusalParts)).toContain("accept-edits, smart, plan, or read-only ask")
    expect(spawnCalls).toEqual([])
    expect(prompts).toEqual([])
    const readonlyParts = await collectParts((await readOnlyDriver.doStream({
      prompt,
      headers: { "x-opencode-session-id": "ses_devin_reader", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds("devin").providerOptions(prompt, { role: { agent: "reader", system: "", updates: [] } }),
    })).stream)
    expect(errorText(readonlyParts)).toBe("")
    expect(modeWrites).toEqual(["ask"])
    expect(prompts).toEqual(["sess_devin_01"])
    const binding = readSessionBindingDocument(readOnlyStore.data.get("root-bindings/ses_devin_reader"))
    expect(binding.kind).toBe("ok")
    if (binding.kind !== "ok") throw new Error("expected a persisted binding document")
    expect(binding.binding.kind).toBe("owned-trajectory")
    if (binding.binding.kind !== "owned-trajectory") throw new Error("expected an owned-trajectory binding")
    expect(binding.binding.scopePolicy?.posture).toBe("resolved")
    expect(binding.binding.scopePolicy?.coverage).toEqual(["read-only-mode"])
    expect(events).toBeDefined()
    expect(store.data.size).toBe(0)
    await refusalDriver.close()
    await readOnlyDriver.close()
  })

  test("Devin plan exit to read-only Q&A and renamed qa-only mode verify live posture on mint, load, and replacement engine with zero prompts on refusal", async () => {
    const planRules = [
      { action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const },
      { action: "edit", resource: "*", effect: "deny" as const, provenance: "role-or-operator" as const },
      { action: "edit", resource: "/Users/operator/.opencode/plan/*", effect: "allow" as const, provenance: "role-or-operator" as const },
    ]
    const qaRules = [
      { action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const },
      { action: "edit", resource: "*", effect: "deny" as const, provenance: "role-or-operator" as const },
      { action: "shell", resource: "*", effect: "deny" as const, provenance: "role-or-operator" as const },
    ]
    const renamedProfileFor = (qaMode: string) => ({
      ...devinProfile,
      ...permissionModesFor({
        ...devinProfile.permissionMetadata!,
        askingPosture: {
          kind: "none" as const,
          reason: "devin-acp-lacks-edit-asking-mode" as const,
          readOnlyQa: {
            modes: [qaMode],
            coveredDenyClasses: ["edit", "shell"],
            requiresLiveModeVerification: true,
          },
        },
      }),
    })

    const runPlanExit = async (opts: {
      readonly qaMode: string
      readonly replaceLiveModes: readonly string[]
      readonly initialLiveModes?: readonly string[]
      readonly startAgent?: "plan" | "reader"
      readonly replaceOnPrompt?: boolean
      readonly coldLoadTurn2?: boolean
    }) => {
      const store = memoryStore()
      const profile = renamedProfileFor(opts.qaMode)
      const initialModes = opts.initialLiveModes ?? ["accept-edits", "smart", opts.qaMode, "plan", "bypass"]
      let currentAgent: "plan" | "reader" = opts.startAgent ?? "plan"
      let spawnCount = 0
      const engine1ModeWrites: string[] = []
      const engine1Prompts: string[] = []
      const engine2ModeWrites: string[] = []
      const engine2Prompts: string[] = []
      const journal: Record<string, unknown>[] = []
      const makeDriver = () => createNativeDelegationDriver({
        profile,
        cwd: "/workspace/sample",
        storage: store,
        sessionParentage: rootParentage,
        permissionBridge: {
          ask: async (ask) => ({ kind: "decided", id: ask.id, effect: "allow", reply: "once", source: "user" }),
        },
        bridgeJournal: (entry) => { journal.push(entry) },
        retryClock: { now: () => 0, wait: async () => {} },
        assessFailure: ({ error }) =>
          error instanceof AcpError && error.operation === "prompt"
            ? { delivery: { kind: "rejected", response: error, evidence: "peer dropped before executing prompt" } }
            : { delivery: { kind: "unknown" } },
        roleScope: async () =>
          currentAgent === "plan"
            ? { kind: "resolved", agent: "plan", rules: planRules, complete: true }
            : { kind: "resolved", agent: "reader", rules: qaRules, complete: true },
        spawnEngine: async () => {
          spawnCount += 1
          const engineIdx = spawnCount
          let alive = true
          let failedOnce = false
          return {
            get alive() { return alive },
            newSession: async () => ({
              sessionId: engineIdx === 1 ? "sess_qa_exit_1" : "sess_qa_exit_2",
              modes: {
                currentModeId: "accept-edits",
                availableModes: (engineIdx === 1 ? initialModes : opts.replaceLiveModes).map((id) => ({ id })),
              },
            }),
            loadSession: async () => ({
              modes: {
                currentModeId: engineIdx === 1 ? "plan" : "smart",
                availableModes: (engineIdx === 1 ? initialModes : opts.replaceLiveModes).map((id) => ({ id })),
              },
            }),
            prompt: async (sessionId: string) => {
              if (opts.replaceOnPrompt === true && engineIdx === 1 && currentAgent === "reader" && !failedOnce) {
                failedOnce = true
                alive = false
                throw new AcpError(-32001, "connection lost", undefined, "session/prompt", devinDialect)
              }
              if (engineIdx === 1) engine1Prompts.push(sessionId)
              else engine2Prompts.push(sessionId)
              return { stopReason: "end_turn", text: "ok", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async (_sessionId: string, modeId: string) => {
              if (engineIdx === 1) engine1ModeWrites.push(modeId)
              else engine2ModeWrites.push(modeId)
              return {}
            },
            setConfigOption: async () => ({}),
            close: async () => {},
          }
        },
      })
      const sim = simulatedNativeIds("devin")
      const driver1 = makeDriver()
      const m1 = { role: "user" as const, content: [{ type: "text" as const, text: "plan it" }] }
      const t1Stamp = sim.stamp([m1], { role: { agent: currentAgent, system: "", updates: [] } })
      const t1 = await collectParts((await driver1.doStream({
        prompt: [m1],
        headers: { "x-opencode-session-id": "ses_qa_exit", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: { devin: { [NATIVE_CONSUMED_KEY]: t1Stamp } },
      })).stream)
      currentAgent = "reader"
      const m2 = [
        m1,
        { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] },
        { role: "user" as const, content: [{ type: "text" as const, text: "answer only" }] },
      ]
      let driver2: ReturnType<typeof makeDriver> | undefined
      if (opts.coldLoadTurn2 === true) {
        await driver1.close()
        driver2 = makeDriver()
      }
      const t2Stamp = sim.stamp(m2, { role: { agent: "reader", system: "", updates: [] } })
      const t2Payload = opts.coldLoadTurn2 === true && (opts.startAgent ?? "plan") === "plan"
        ? {
            ...t2Stamp,
            history: [
              { id: t2Stamp.rows[0]!.id, kind: "user" as const, text: "plan it" },
              { id: t2Stamp.rows[1]!.id, kind: "assistant" as const, text: "ok" },
            ],
          }
        : t2Stamp
      const t2 = await collectParts((await (driver2 ?? driver1).doStream({
        prompt: m2,
        headers: { "x-opencode-session-id": "ses_qa_exit", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: { devin: { [NATIVE_CONSUMED_KEY]: t2Payload } },
      })).stream)
      await (driver2 ?? driver1).close()
      return {
        t1Error: errorText(t1),
        t2Error: errorText(t2),
        engine1ModeWrites,
        engine1Prompts,
        engine2ModeWrites,
        engine2Prompts,
        journal,
      }
    }

    // Warm Engine 1 plan exit to Devin Q&A fails closed when live "ask" is absent (zero Turn-2 mode writes / prompts).
    const warmMissing = await runPlanExit({
      qaMode: "ask",
      initialLiveModes: ["accept-edits", "smart", "plan", "bypass"],
      replaceLiveModes: ["accept-edits", "smart", "plan", "bypass"],
      replaceOnPrompt: false,
    })
    expect(warmMissing.t1Error).toBe("")
    expect(warmMissing.t2Error).toContain("does not advertise ask mode")
    expect(warmMissing.engine1ModeWrites).toEqual(["plan"])
    expect(warmMissing.engine1Prompts).toEqual(["sess_qa_exit_1"])
    expect(warmMissing.journal.some((entry) => entry.event === "refused" && entry.reason === "asking-mode-unadvertised")).toBe(true)

    // Cold-load Engine 2 (session/load) fails closed when reloaded catalog omits "ask".
    const coldLoadMissing = await runPlanExit({
      qaMode: "ask",
      startAgent: "reader",
      initialLiveModes: ["accept-edits", "smart", "ask", "plan", "bypass"],
      replaceLiveModes: ["accept-edits", "smart", "plan", "bypass"],
      coldLoadTurn2: true,
    })
    expect(coldLoadMissing.t1Error).toBe("")
    expect(coldLoadMissing.t2Error).toContain("does not advertise ask mode")
    expect(coldLoadMissing.engine2ModeWrites).toEqual([])
    expect(coldLoadMissing.engine2Prompts).toEqual([])
    expect(coldLoadMissing.journal.some((entry) => entry.event === "refused" && entry.reason === "asking-mode-unadvertised")).toBe(true)

    // Cold plan-exit rotation on Engine 2 (session/new) fails closed when live catalog omits "ask".
    const coldPlanExitMissing = await runPlanExit({
      qaMode: "ask",
      startAgent: "plan",
      initialLiveModes: ["accept-edits", "smart", "ask", "plan", "bypass"],
      replaceLiveModes: ["accept-edits", "smart", "plan", "bypass"],
      coldLoadTurn2: true,
    })
    expect(coldPlanExitMissing.t1Error).toBe("")
    expect(coldPlanExitMissing.t2Error).toContain("does not advertise ask mode")
    expect(coldPlanExitMissing.engine2ModeWrites).toEqual([])
    expect(coldPlanExitMissing.engine2Prompts).toEqual([])
    expect(coldPlanExitMissing.journal.some((entry) => entry.event === "refused" && entry.reason === "asking-mode-unadvertised")).toBe(true)

    // Plan exit to Devin Q&A succeeds on replacement engine when "ask" is live-advertised.
    const replacedOk = await runPlanExit({
      qaMode: "ask",
      replaceLiveModes: ["accept-edits", "smart", "ask", "plan", "bypass"],
      replaceOnPrompt: true,
    })
    expect(replacedOk.t1Error).toBe("")
    expect(replacedOk.t2Error).toBe("")
    expect(replacedOk.engine2ModeWrites).toEqual(["ask"])
    expect(replacedOk.engine2Prompts).toEqual(["sess_qa_exit_1"])

    // Plan exit to Devin Q&A fails closed on replacement engine when "ask" disappears (zero prompts / mode writes!).
    const replacedMissing = await runPlanExit({
      qaMode: "ask",
      replaceLiveModes: ["accept-edits", "smart", "plan", "bypass"],
      replaceOnPrompt: true,
    })
    expect(replacedMissing.t1Error).toBe("")
    expect(replacedMissing.t2Error).toContain("does not advertise ask mode")
    expect(replacedMissing.engine2ModeWrites).toEqual([])
    expect(replacedMissing.engine2Prompts).toEqual([])
    expect(replacedMissing.journal.some((entry) => entry.event === "refused" && entry.reason === "asking-mode-unadvertised")).toBe(true)

    // qa-only peer matrix: unmodified devinProfile refuses fresh mint (0 mode writes, 0 prompts);
    // single-row metadata rename drives fresh mint, cold load, and mid-turn replacement cleanly.
    const qaOnlyLiveModes = ["accept-edits", "smart", "qa-only", "plan", "bypass"]
    const runQaOnlyMatrix = async (profile: typeof devinProfile, runFollowUps: boolean) => {
      const store = memoryStore()
      let spawnCount = 0
      const modeWrites: string[] = []
      const prompts: string[] = []
      const makeDriver = (dropPromptOnce: boolean) => {
        let driverSpawns = 0
        return createNativeDelegationDriver({
        profile,
        cwd: "/workspace/sample",
        storage: store,
        sessionParentage: rootParentage,
        permissionBridge: {
          ask: async (ask) => ({ kind: "decided", id: ask.id, effect: "allow", reply: "once", source: "user" }),
        },
        retryClock: { now: () => 0, wait: async () => {} },
        assessFailure: ({ error }) =>
          error instanceof AcpError && error.operation === "prompt"
            ? { delivery: { kind: "rejected", response: error, evidence: "peer dropped before executing prompt" } }
            : { delivery: { kind: "unknown" } },
        roleScope: async () => ({ kind: "resolved", agent: "reader", rules: qaRules, complete: true }),
        spawnEngine: async () => {
          spawnCount += 1
          driverSpawns += 1
          const engineIdx = driverSpawns
          let alive = true
          let failedOnce = false
          return {
            get alive() { return alive },
            newSession: async () => ({
              sessionId: "sess_qa_only_1",
              modes: { currentModeId: "accept-edits", availableModes: qaOnlyLiveModes.map((id) => ({ id })) },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "smart", availableModes: qaOnlyLiveModes.map((id) => ({ id })) },
            }),
            prompt: async (sessionId: string) => {
              if (dropPromptOnce && engineIdx === 1 && !failedOnce) {
                failedOnce = true
                alive = false
                throw new AcpError(-32001, "connection lost", undefined, "session/prompt", devinDialect)
              }
              prompts.push(sessionId)
              return { stopReason: "end_turn", text: "ok", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async (_sessionId: string, modeId: string) => {
              modeWrites.push(modeId)
              return {}
            },
            setConfigOption: async () => ({}),
            close: async () => {},
          }
        },
        })
      }
      const sim = simulatedNativeIds("devin")
      const d1 = makeDriver(false)
      const m1 = { role: "user" as const, content: [{ type: "text" as const, text: "mint qa" }] }
      const r1 = await collectParts((await d1.doStream({
        prompt: [m1],
        headers: { "x-opencode-session-id": "ses_qa_only", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: sim.providerOptions([m1], { role: { agent: "reader", system: "", updates: [] } }),
      })).stream)
      await d1.close()
      if (!runFollowUps) {
        return { r1Error: errorText(r1), r2Error: "", r3Error: "", modeWrites, prompts, spawnCount }
      }
      const d2 = makeDriver(false)
      const m2 = [m1, { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] }, { role: "user" as const, content: [{ type: "text" as const, text: "cold load qa" }] }]
      const r2 = await collectParts((await d2.doStream({
        prompt: m2,
        headers: { "x-opencode-session-id": "ses_qa_only", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: sim.providerOptions(m2, { role: { agent: "reader", system: "", updates: [] } }),
      })).stream)
      await d2.close()
      const d3 = makeDriver(true)
      const m3 = [...m2, { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] }, { role: "user" as const, content: [{ type: "text" as const, text: "replace qa" }] }]
      const r3 = await collectParts((await d3.doStream({
        prompt: m3,
        headers: { "x-opencode-session-id": "ses_qa_only", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: sim.providerOptions(m3, { role: { agent: "reader", system: "", updates: [] } }),
      })).stream)
      await d3.close()
      return { r1Error: errorText(r1), r2Error: errorText(r2), r3Error: errorText(r3), modeWrites, prompts, spawnCount }
    }

    const unmodifiedRed = await runQaOnlyMatrix(devinProfile, false)
    expect(unmodifiedRed.r1Error).toContain("does not advertise ask mode")
    expect(unmodifiedRed.modeWrites).toEqual([])
    expect(unmodifiedRed.prompts).toEqual([])

    const renamedGreen = await runQaOnlyMatrix(renamedProfileFor("qa-only"), true)
    expect(renamedGreen.r1Error).toBe("")
    expect(renamedGreen.r2Error).toBe("")
    expect(renamedGreen.r3Error).toBe("")
    expect(renamedGreen.spawnCount).toBe(4)
    expect(renamedGreen.modeWrites).toEqual(["qa-only", "qa-only", "qa-only", "qa-only"])
    expect(renamedGreen.prompts).toEqual(["sess_qa_only_1", "sess_qa_only_1", "sess_qa_only_1"])
  })

  test("Preserves supportsImages meta, mcp serversChanged handling, and structured retryable quota classification", () => {
    expect(devinDialect.notification?.(DEVIN_WIRE.method.mcpServersChanged, { sessionId: "sess_devin_01", servers: [{ name: "a" }] })).toEqual({
      type: "output",
      line: {
        channel: "mcp",
        level: "info",
        message: "mcp servers changed (1)",
        sessionId: "sess_devin_01",
      },
    })
    const structured = new AcpError(-32000, "rate limit reached", { [DEVIN_WIRE.meta.retryable]: true }, "session/prompt", devinDialect)
    expect(structured.failureClass).toBe("quota")
    expect(structured.retryable).toBe(true)
    const messageOnly = new AcpError(-32000, "rate limit reached", undefined, "session/prompt", devinDialect)
    expect(messageOnly.failureClass).toBe("quota")
    expect(messageOnly.retryable).toBe(false)
  })
})

describe("ACP-V2-68 Cursor / Grok Build agent-host 2.0.25 live contracts", () => {
  test("Grok default/plan/ask and Cursor CLI agent/plan/ask verify asking and delegated postures", () => {
    expect(cursorProfile.delegatedModes).toEqual(["agent", "default"])
    expect(cursorProfile.askingModes).toBeUndefined()
    const grokModes = ["default", "plan", "ask"]
    const cursorModes = ["agent", "plan", "ask"]
    expect(resolveProfileMode(grokModes, "agent", cursorProfile.delegatedModes)).toBe("default")
    expect(resolveProfileMode(cursorModes, "agent", cursorProfile.delegatedModes)).toBe("agent")
    expect(selectPermissionMode({
      harness: cursorProfile.id,
      metadata: cursorProfile.permissionMetadata,
      delegatedMode: cursorProfile.delegatedMode,
      delegatedModes: cursorProfile.delegatedModes,
      planMode: cursorProfile.planMode,
      planModes: cursorProfile.planModes,
      intent: { posture: "resolved", agent: "build" },
      admittedRestrictions: new Map([["edit", { hasDeny: false, hasAsk: true }]]),
      explicitRestrictions: new Map([["edit", { hasDeny: false, hasAsk: true }]]),
      editRule: "ask",
      permissionMediationAvailable: true,
      planCapacityAvailable: true,
    })).toEqual({
      kind: "asking",
      mode: "agent",
      modeCandidates: ["agent", "default"],
      regime: "asking",
    })
    expect(evaluateAskingCoverageSupport({ harness: "cursor", metadata: cursorProfile.permissionMetadata, mode: "agent", permissionMediationAvailable: true, availableModeIds: cursorModes }))
      .toMatchObject({ kind: "supported", channelId: "asking-mode" })
    expect(evaluateAskingCoverageSupport({ harness: "cursor", metadata: cursorProfile.permissionMetadata, mode: "default", permissionMediationAvailable: true, availableModeIds: grokModes }))
      .toMatchObject({ kind: "supported", channelId: "asking-mode" })
    expect(evaluateAskingCoverageSupport({ harness: "cursor", metadata: cursorProfile.permissionMetadata, mode: "ask", permissionMediationAvailable: true, availableModeIds: grokModes }))
      .toMatchObject({ kind: "unsupported", reason: "mode-not-asking" })
  })

  test("live models._meta.totalContextTokens 256000 publishes limit.context 256000 for grok-4.7 only", () => {
    const cursor = FIXTURES.cursor
    const options = decodedOptions("cursor")
    expect(cursor.sessionNew.models.currentModelId).toBe("grok-4.7")
    expect(cursor.sessionNew.models.availableModels[0]?._meta).toEqual({ agentType: "grok-build-plan", totalContextTokens: 256000 })
    const limits = decodeModelContextLimits({ models: cursor.sessionNew.models })
    expect(limits).toEqual([{ modelId: "grok-4.7", tokens: 256000 }])
    // Catalog-level metadata only applies to models listed in that response's availableModels.
    const catalogLevel = decodeModelContextLimits({
      models: {
        _meta: { totalContextTokens: 999999 },
        availableModels: [{ modelId: "grok-4.7" }, { modelId: "listed-other" }],
      },
    })
    expect(catalogLevel).toEqual([
      { modelId: "grok-4.7", tokens: 999999 },
      { modelId: "listed-other", tokens: 999999 },
    ])
    expect(normalizeObservedModelContextLimits([{ modelId: "grok-4.7", tokens: 256000 }, { modelId: "grok-4.7", tokens: 1 }, { modelId: "", tokens: 2 }, { modelId: "zero", tokens: 0 }]))
      .toEqual([{ modelId: "grok-4.7", tokens: 256000 }])
    const snapshot = extractSessionCatalog({
      sessionId: cursor.sessionNew.sessionId,
      configOptions: options,
      modes: cursor.sessionNew.modes,
      modelContextLimits: limits,
    }, "2026-12-21T00:00:00.000Z", cursorProfile)
    expect(snapshot.modelContextLimits).toEqual([{ modelId: "grok-4.7", tokens: 256000 }])
    const evidence = buildScopedCatalogEvidence({
      harness: "cursor",
      acpBinary: { path: "/opt/bin/cursor", version: "2.0.25" },
      authEpoch: 0,
      cwd: "/workspace/sample",
      catalog: snapshot,
    })
    expect(projectCatalogToProviderModels(cursorProfile, "provider-catalog", evidence).models["grok-4.7"]?.contextLimit).toBe(256000)
    const extendedSnapshot = extractSessionCatalog({
      sessionId: cursor.sessionNew.sessionId,
      configOptions: [{
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "grok-4.7",
        options: [
          { value: "grok-4.7", name: "Grok 4.7" },
          { value: "unrelated-model", name: "Unrelated Model" },
        ],
      }],
      modes: cursor.sessionNew.modes,
      modelContextLimits: limits,
    }, "2026-12-21T00:00:00.000Z", cursorProfile)
    expect(extendedSnapshot.models).toEqual(["grok-4.7", "unrelated-model"])
    const extendedEvidence = buildScopedCatalogEvidence({
      harness: "cursor",
      acpBinary: { path: "/opt/bin/cursor", version: "2.0.25" },
      authEpoch: 0,
      cwd: "/workspace/sample",
      catalog: extendedSnapshot,
    })
    const extendedProjected = projectCatalogToProviderModels(cursorProfile, "provider-catalog", extendedEvidence)
    expect(extendedProjected.models["grok-4.7"]?.contextLimit).toBe(256000)
    expect(extendedProjected.models["unrelated-model"]?.id).toBe("unrelated-model")
    expect(extendedProjected.models["unrelated-model"]?.contextLimit).toBeUndefined()
    const publisher = createCatalogPublisher({
      profile: cursorProfile,
      catalog: {
        seed: evidence,
        scope: () => ({ harness: "cursor", acpBinary: { path: "/opt/bin/cursor", version: "2.0.25" }, authEpoch: 0, cwd: "/workspace/sample" }),
      },
      provider: () => undefined,
      journalDrift: () => {},
    })
    const rows = publisher.inventory()
    const grok = rows.find((row) => String(row.id) === "grok-4.7")
    expect(grok?.limit.context).toBe(256000)
    expect(grok?.variants).toEqual([])
    const extendedPublisher = createCatalogPublisher({
      profile: cursorProfile,
      catalog: {
        seed: extendedEvidence,
        scope: () => ({ harness: "cursor", acpBinary: { path: "/opt/bin/cursor", version: "2.0.25" }, authEpoch: 0, cwd: "/workspace/sample" }),
      },
      provider: () => undefined,
      journalDrift: () => {},
    })
    const extendedRows = extendedPublisher.inventory()
    expect(extendedRows.find((row) => String(row.id) === "grok-4.7")?.limit.context).toBe(256000)
    expect(extendedRows.find((row) => String(row.id) === "unrelated-model")?.limit.context).toBe(0)
  })

  test("Grok Build tool roles classify read_file, search_replace, hashline_edit, run_terminal_cmd/command, list_dir, web_search, web_fetch, and Task case-safely while leaving todo_write non-write", () => {
    const expected = [
      ["read_file", "read"],
      ["search_replace", "edit"],
      ["hashline_edit", "edit"],
      ["run_terminal_cmd", "shell"],
      ["run_terminal_command", "shell"],
      ["list_dir", "list"],
      ["web_search", "websearch"],
      ["web_fetch", "webfetch"],
      ["Task", "subagent"],
      ["TASK", "subagent"],
      ["read", "read"],
      ["write", "write"],
      ["grep", "grep"],
      ["glob", "glob"],
      ["webSearch", "websearch"],
    ] as const
    for (const [name, role] of expected) {
      expect({ name, role: cursorDialect.toolRole?.(name) }).toEqual({ name, role })
      expect(cursorDialect.toolFacts?.({ name, kind: "other", rawInput: {} })?.toolRole).toBe(role)
    }
    expect(cursorDialect.toolRole?.("todo_write")).toBeUndefined()
    expect(cursorDialect.toolFacts?.({ name: "todo_write", kind: "other", rawInput: {} })?.toolRole).toBeUndefined()
  })
})

describe("ACP-V2-68 Claude-ACP 0.118.1 live contracts", () => {
  test("live snapshot decodes models, modes, boolean fast/ultracode, and systemPrompt override capability", () => {
    const claude = FIXTURES["claude-acp"]
    const initialized = parseInitializeResult(claude.initialize)
    expect(initialized?.protocolVersion).toBe(1)
    expect(initialized?.agentCapabilities?.sessionCapabilities).toMatchObject({ systemPrompt: { mode: { override: {} } } })
    expect(claude.sessionNew.modes.availableModes.map((mode) => mode.id)).toEqual(["default", "acceptEdits", "plan", "auto", "bypassPermissions"])
    const options = decodedOptions("claude-acp")
    expect(options.map((option) => option.id)).toEqual(["model", "effort", "fast", "ultracode", "mode", "agent"])
    const model = options.find((option) => option.id === "model")
    expect(model?.options?.map((choice) => choice.value)).toEqual(["default", "opus", "fable", "sonnet", "haiku"])
    expect(findCatalogFacet(options, "effort", claudeAcpProfile)?.options?.map((choice) => choice.value))
      .toEqual(["default", "low", "medium", "high", "xhigh", "max"])
    expect(options.find((option) => option.id === "fast")).toMatchObject({ type: "boolean", category: "speed", currentValue: "false" })
    expect(options.find((option) => option.id === "ultracode")).toMatchObject({ type: "boolean", category: "model_config", currentValue: "false" })
    expect(claudeAcpProfile.delegatedModes).toEqual(["default", "auto"])
    const autoApproving = claudeAcpProfile.permissionMetadata?.autoApprovingModes ?? []
    expect(autoApproving).not.toContain("dontAsk")
    expect(autoApproving).not.toContain("accept-edits")
    expect(autoApproving).toContain("acceptEdits")
    expect(evaluateAskingCoverageSupport({ harness: "claude-acp", metadata: claudeAcpProfile.permissionMetadata, mode: "default", permissionMediationAvailable: true }))
      .toMatchObject({ kind: "supported" })
    expect(evaluateAskingCoverageSupport({ harness: "claude-acp", metadata: claudeAcpProfile.permissionMetadata, mode: "acceptEdits", permissionMediationAvailable: true }))
      .toMatchObject({ kind: "unsupported", reason: "mode-not-asking" })
    expect(claudeAcpDialect.updateMeta?.({
      _meta: { usage: { input_tokens: 11, output_tokens: 2, cache_read_input_tokens: 3 } },
    })).toEqual({ inputTokens: 11, outputTokens: 2, cachedReadTokens: 3 })
    expect(claudeAcpDialect.updateMeta?.({
      _meta: { inputTokens: 11, outputTokens: 2, cachedReadTokens: 3 },
    })).toEqual({ inputTokens: 11, outputTokens: 2, cachedReadTokens: 3 })
  })

  test("fast and ultracode boolean writes confirm through resilient learning and boolean-to-select mapping stays explicit", async () => {
    const options = decodedOptions("claude-acp")
    let catalog = learnSessionCatalog({ configOptions: options, modes: FIXTURES["claude-acp"].sessionNew.modes }, claudeAcpProfile)
    const writes: Array<{ readonly configId: string; readonly value: string | boolean }> = []
    for (const configId of ["fast", "ultracode"]) {
      const result = await executeConfigOptionWrite({
        engine: {
          setConfigOption: async (_sessionId, id, value) => {
            writes.push({ configId: id, value })
            const updated = catalog.rawConfigOptions.map((option) =>
              option.id === id ? { ...option, currentValue: String(value) } : option)
            return { configOptions: updated }
          },
        },
        sessionId: "sess_claude-acp_01",
        catalog,
        optionId: configId,
        value: true,
        profile: claudeAcpProfile,
      })
      expect(result.kind).toBe("confirmed")
      if (result.kind === "confirmed") {
        expect(result.observed).toBe("true")
        catalog = result.catalog
      }
    }
    expect(writes).toEqual([{ configId: "fast", value: true }, { configId: "ultracode", value: true }])
    expect(catalog.rawConfigOptions.find((option) => option.id === "fast")?.currentValue).toBe("true")
    expect(catalog.rawConfigOptions.find((option) => option.id === "ultracode")?.currentValue).toBe("true")
    // Synthetic select-facet mapping: a boolean write maps to on/off only for live select choices.
    const selectCatalog = learnSessionCatalog({
      configOptions: [{ id: "toggle", name: "Toggle", type: "select", currentValue: "off", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] }],
    })
    const selectResult = await executeConfigOptionWrite({
      engine: { setConfigOption: async (_sessionId, _id, value) => ({ configOptions: [{ id: "toggle", name: "Toggle", type: "select", currentValue: String(value), options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] }] }) },
      sessionId: "sess_synthetic_select",
      catalog: selectCatalog,
      optionId: "toggle",
      value: true,
    })
    expect(selectResult).toMatchObject({ kind: "confirmed", observed: "on" })
  })

  test("decoupled top-level systemPrompt threads append/override across session new/load/resume/fork strictly by advertised capability", async () => {
    const captured: Record<string, Array<readonly unknown[]>> = { new: [], load: [], resume: [], fork: [] }
    const makeEngine = (agentCapabilities: AcpJsonObject) => ({
      alive: true,
      initialized: { protocolVersion: 1, agentCapabilities },
      newSession: async (...args: readonly unknown[]) => {
        captured.new!.push(args)
        return { sessionId: "sess_claude-acp_01", modes: { currentModeId: "default", availableModes: [{ id: "default" }] } }
      },
      loadSession: async (...args: readonly unknown[]) => {
        captured.load!.push(args)
        return { modes: { currentModeId: "default", availableModes: [{ id: "default" }] } }
      },
      resumeSession: async (...args: readonly unknown[]) => {
        captured.resume!.push(args)
        return { modes: { currentModeId: "default", availableModes: [{ id: "default" }] } }
      },
      forkSession: async (...args: readonly unknown[]) => {
        captured.fork!.push(args)
        return { sessionId: "sess_claude-acp_fork", modes: { currentModeId: "default", availableModes: [{ id: "default" }] } }
      },
      prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    })
    const fullCaps = { sessionCapabilities: { systemPrompt: { mode: { override: {} } } } }
    const client = createV1CanonicalClient(makeEngine(fullCaps), "claude")
    await client.newSession({ cwd: "/workspace/sample", mcpServers: [] }, { systemPrompt: "be brief", systemPromptMode: "override" })
    expect(captured.new?.[0]?.[4]).toEqual({ mode: "override", content: [{ type: "text", text: "be brief" }] })
    expect(captured.new?.[0]?.[2]).toBeUndefined()
    await client.resumeSession({ sessionId: "sess_claude-acp_01", cwd: "/workspace/sample", mcpServers: [], systemPrompt: "keep context" })
    expect(captured.load?.[0]?.[5]).toEqual({ mode: "append", content: [{ type: "text", text: "keep context" }] })
    await client.resumeSession({ sessionId: "sess_claude-acp_01", cwd: "/workspace/sample", mcpServers: [], systemPrompt: "keep context" }, { preferResume: true })
    expect(captured.resume?.[0]?.[5]).toEqual({ mode: "append", content: [{ type: "text", text: "keep context" }] })
    await client.forkSession?.({ sessionId: "sess_claude-acp_01", cwd: "/workspace/sample", mcpServers: [], systemPrompt: "fork prompt" }, { systemPromptMode: "override" })
    expect(captured.fork?.[0]?.[5]).toEqual({ mode: "override", content: [{ type: "text", text: "fork prompt" }] })
    const appendOnly = createV1CanonicalClient(makeEngine({ sessionCapabilities: { systemPrompt: {} } }), "claude")
    await expect(appendOnly.newSession({ cwd: "/workspace/sample", mcpServers: [] }, { systemPrompt: "x", systemPromptMode: "override" })).rejects.toThrow(/invalid|override|unsupported/i)
    await appendOnly.newSession({ cwd: "/workspace/sample", mcpServers: [] }, { systemPrompt: "x" })
    expect(captured.new?.[1]?.[4]).toEqual({ mode: "append", content: [{ type: "text", text: "x" }] })
    const none = createV1CanonicalClient(makeEngine({}), "claude")
    await none.newSession({ cwd: "/workspace/sample", mcpServers: [] }, { systemPrompt: "x" })
    expect(captured.new?.[2]?.[4]).toBeUndefined()
    const viaMeta = createV1CanonicalClient(makeEngine(fullCaps), "meta", (text) => ({ instructions: text }))
    await viaMeta.newSession({ cwd: "/workspace/sample", mcpServers: [] }, { systemPrompt: "once", systemPromptMode: "override" })
    expect(captured.new?.[3]?.[2]).toEqual({ instructions: "once" })
    expect(captured.new?.[3]?.[4]).toBeUndefined()
    expect(() => wireSystemPromptFor({ mode: "append", content: [{ type: "text", text: "x" }] }, undefined)).toThrow()
    expect(() => wireSystemPromptFor({ mode: "override", content: [{ type: "text", text: "x" }] }, { sessionCapabilities: { systemPrompt: {} } })).toThrow()
  })

  test("auth/status_update capture maps states honestly, treats vendor _auth/status_update as alias, ignores non-schema status, and falls back to sessionId", () => {
    expect(decodeAuthStatusNotification("auth/status_update", { state: "authenticated" })).toEqual({ state: "authenticated", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { state: "unauthenticated" })).toEqual({ state: "unauthenticated", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { state: "not_required" })).toEqual({ state: "not_required", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { state: "unknown" })).toEqual({ state: "unknown", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("_auth/status_update", { state: "authenticated" }, claudeAcpDialect)).toEqual({ state: "authenticated", source: "_auth/status_update" })
    // The captured summary labeled "other" via a non-schema status field is never an observed auth state.
    expect(decodeAuthStatusNotification("auth/status_update", { status: "other" })).toBeUndefined()
    expect(decodeAuthStatusNotification("auth/status_update", { state: "other" })).toEqual({ state: "unknown", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("session/update", { state: "authenticated" })).toBeUndefined()
    expect(sessionAuthVerifiedFor({ state: "authenticated" }, "")).toBe(true)
    expect(sessionAuthVerifiedFor({ state: "not_required" }, "")).toBe(true)
    expect(sessionAuthVerifiedFor({ state: "unauthenticated" }, "sess_claude-acp_01")).toBe(false)
    expect(sessionAuthVerifiedFor({ state: "unknown" }, "sess_claude-acp_01")).toBe(true)
    expect(sessionAuthVerifiedFor({ state: "unknown" }, "")).toBe(false)
    expect(sessionAuthVerifiedFor(undefined, "sess_github-copilot_01")).toBe(true)
    expect(FIXTURES["claude-acp"].authStatusUpdates).toEqual([
      { method: "_auth/status_update", status: "other" },
      { method: "auth/status_update", status: "other" },
    ])
    expect(FIXTURES["claude-acp"].receivedNotifications).toMatchObject({ "_auth/status_update": 1, "auth/status_update": 1 })
  })

  test("Acp captures connection-level auth/status_update before session/new completion and exposes latestAuthStatus on the result", async () => {
    const dir = scratchDir()
    const log = join(dir, "wire.ndjson")
    const acp = await Acp.spawn({
      argv: [process.execPath, join(import.meta.dir, "fake-acp.ts"), "acp"],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: claudeAcpDialect,
      env: {
        FAKE_ACP_LOG: log,
        FAKE_ACP_DIALECT: "claude-acp",
        FAKE_ACP_AUTH_NOTIFY: "1",
        FAKE_ACP_AUTH_STATE: "unauthenticated",
      },
    })
    try {
      const session = await acp.newSession(dir)
      expect(acp.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
      expect(session.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
      const snapshot = extractSessionCatalog(session, "2026-12-21T00:00:00.000Z", claudeAcpProfile)
      expect(snapshot.sessionAuthVerified).toBe(false)
    } finally {
      await acp.close()
    }
  }, 15_000)

  test("transient authEpoch refresh retains LKG (harness, acpBinary) models while sign-out, auth failure, account/binary change, and environment clear it", async () => {
    const publisher = () => {
      const bin = { path: CLAUDE_BIN.path, version: CLAUDE_BIN.version }
      let scope = { harness: "claude-acp", acpBinary: bin, authEpoch: 1, accountId: "default", cwd: "/workspace/sample" }
      const pub = createCatalogPublisher({
        profile: claudeAcpProfile,
        catalog: { seed: claudeEvidence(1, ["default", "haiku"]), scope: () => scope },
        provider: () => undefined,
        journalDrift: () => {},
      })
      return { pub, setScope: (next: typeof scope) => { scope = next }, getScope: () => scope, bin }
    }
    const hasHaiku = (rows: ReturnType<ReturnType<typeof createCatalogPublisher>["inventory"]>) =>
      rows.some((row) => String(row.id) === "haiku")
    const first = publisher()
    expect(hasHaiku(first.pub.inventory())).toBe(true)
    first.setScope({ ...first.getScope(), authEpoch: 2 })
    await first.pub.invalidate("transient-auth-refresh")
    const retained = first.pub.inventory()
    expect(hasHaiku(retained)).toBe(true)
    expect(retained.find((row) => String(row.id) === "haiku")?.limit.context).toBe(200000)
    expect(retained.some((row) => String(row.id) === "opus")).toBe(false)

    const signedOut = publisher()
    signedOut.pub.inventory()
    signedOut.setScope({ ...signedOut.getScope(), authEpoch: 2 })
    await signedOut.pub.invalidate("signed-out")
    expect(hasHaiku(signedOut.pub.inventory())).toBe(false)

    const authFailed = publisher()
    authFailed.pub.inventory()
    authFailed.setScope({ ...authFailed.getScope(), authEpoch: 2 })
    await authFailed.pub.invalidate("auth-failure")
    expect(hasHaiku(authFailed.pub.inventory())).toBe(false)

    const accountChanged = publisher()
    accountChanged.pub.inventory()
    accountChanged.setScope({ ...accountChanged.getScope(), accountId: "acct_other" })
    expect(hasHaiku(accountChanged.pub.inventory())).toBe(false)
    await accountChanged.pub.invalidate("transient-auth-refresh")
    expect(hasHaiku(accountChanged.pub.inventory())).toBe(false)

    const binaryChanged = publisher()
    binaryChanged.pub.inventory()
    binaryChanged.setScope({ ...binaryChanged.getScope(), acpBinary: { path: "/opt/bin/claude-acp-2", version: "0.118.1" } })
    expect(hasHaiku(binaryChanged.pub.inventory())).toBe(false)
    await binaryChanged.pub.invalidate("transient-auth-refresh")
    expect(hasHaiku(binaryChanged.pub.inventory())).toBe(false)

    const envCleared = publisher()
    envCleared.pub.inventory()
    await envCleared.pub.invalidate("environment")
    expect(hasHaiku(envCleared.pub.inventory())).toBe(false)
  })

  test("launch.acpPackage-scoped installed package.json version detection keeps direct non-package binaries at zero-execute null", () => {
    const dir = scratchDir()
    const packageDir = join(dir, "node_modules", "@agentclientprotocol", "claude-agent-acp")
    const bin = join(packageDir, "dist", "claude-acp.js")
    const write = (path: string, body: string) => {
      mkdirSync(join(path, ".."), { recursive: true })
      writeFileSync(path, body)
    }
    write(bin, "#!/bin/sh\nexit 0\n")
    chmodSync(bin, 0o755)
    write(join(packageDir, "package.json"), JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: "0.118.1", bin: { "claude-agent-acp": "dist/claude-acp.js" } }))
    write(join(packageDir, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.1.2" }))
    write(join(packageDir, "node_modules", "@anthropic-ai", "claude-code", "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "2.1.353" }))
    const env = { PATH: "/usr/bin:/bin" }
    const claude = resolveLaunch(claudeAcpProfile.launch, { optionBin: bin }, dir, env)
    expect(claude.outcome).toMatchObject({
      kind: "resolved",
      acpBinaryVersion: "0.118.1",
      bundledCli: [
        { package: "@anthropic-ai/claude-agent-sdk", version: "0.1.2" },
        { package: "@anthropic-ai/claude-code", version: "2.1.353" },
      ],
    })
    const direct = resolveLaunch(devinProfile.launch, { optionBin: bin }, dir, env)
    expect(direct.outcome).toMatchObject({ kind: "resolved", acpBinaryVersion: null })
    const missingManifest = join(dir, "plain-acp")
    write(missingManifest, "#!/bin/sh\nexit 0\n")
    chmodSync(missingManifest, 0o755)
    expect(resolveLaunch(claudeAcpProfile.launch, { optionBin: missingManifest }, dir, env).outcome)
      .toMatchObject({ kind: "resolved", acpBinaryVersion: null })
  })

  test("defined-identity guard enriches null->version only for same-artifact identities and rejects distinct versions", () => {
    const identity = { path: "/opt/bin/claude-acp", realpath: "/opt/bin/claude-acp", sha256: "a".repeat(64), dependencies: [] }
    const otherIdentity = { ...identity, sha256: "b".repeat(64) }
    const stamped = { harness: "claude-acp", acpBinary: { path: "/opt/bin/claude-acp", version: null, identity }, authEpoch: 0, accountId: "default", cwd: "/workspace/sample" }
    const expected = { harness: "claude-acp", acpBinary: { path: "/opt/bin/claude-acp", version: "0.118.1", identity }, authEpoch: 0, accountId: "default", cwd: "/workspace/sample" }
    expect(classifyRowScope(stamped, expected).kind).toBe("in-scope")
    expect(classifyRowScope({ ...stamped, acpBinary: { path: "/opt/bin/claude-acp", version: null } }, expected))
      .toEqual({ kind: "foreign-scope", mismatchedFields: ["acpBinary.version", "acpBinary.identity"] })
    expect(classifyRowScope({ ...stamped, acpBinary: { ...stamped.acpBinary, identity: otherIdentity } }, expected))
      .toEqual({ kind: "foreign-scope", mismatchedFields: ["acpBinary.version", "acpBinary.identity"] })
    expect(classifyRowScope({ ...stamped, acpBinary: { ...stamped.acpBinary, version: "0.115.0" } }, expected))
      .toEqual({ kind: "foreign-scope", mismatchedFields: ["acpBinary.version"] })
  })
})

describe("ACP-V2-68 GitHub Copilot 1.0.129 live contracts", () => {
  test("live snapshot keeps 0 models/efforts, mode URIs + allow_all, 7-level effortVocabulary, single-source posture, stdio MCP, and darwin logout", async () => {
    const copilot = FIXTURES["github-copilot"]
    const initialized = parseInitializeResult(copilot.initialize)
    expect(initialized?.protocolVersion).toBe(1)
    expect(copilot.sessionNew.modes.availableModes.map((mode) => mode.id)).toEqual([
      "https://agentclientprotocol.com/protocol/session-modes#agent",
      "https://agentclientprotocol.com/protocol/session-modes#plan",
      "https://agentclientprotocol.com/protocol/session-modes#autopilot",
    ])
    const options = decodedOptions("github-copilot")
    expect(options.map((option) => option.id)).toEqual(["mode", "allow_all"])
    expect(options.find((option) => option.id === "allow_all")?.options?.map((choice) => choice.value)).toEqual(["off", "auto", "on"])
    expect(findCatalogFacet(options, "model")).toBeUndefined()
    expect(findCatalogFacet(options, "effort", githubCopilotProfile)).toBeUndefined()
    expect(githubCopilotProfile.effortVocabulary).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
    expect(githubCopilotProfile.askingModes).toBeUndefined()
    expect(githubCopilotProfile.askingMode).toBeUndefined()
    expect(githubCopilotProfile.permissionsFacet).toEqual({ id: "allow_all", askingValue: "off" })
    expect(githubCopilotProfile.permissionMetadata?.askingPosture).toEqual({
      kind: "permissions-facet",
      facet: { id: "allow_all", askingValue: "off" },
      coveredAskClasses: [...INTERACTIVE_ASK_CLASSES],
    })
    expect(githubCopilotProfile.signOutAction).toMatchObject({
      kind: "cli",
      target: { kind: "variant-cli" },
      args: ["logout"],
      stripArgvFlags: ["--acp"],
      isolatedOnly: true,
    })
    const copilotSignOut = githubCopilotProfile.signOutAction
    expect(copilotSignOut?.kind).toBe("cli")
    if (copilotSignOut?.kind !== "cli") throw new Error("expected copilot cli sign-out action")
    expect(copilotSignOut.skipPlatforms).toBeUndefined()
    const darwinHome = scratchDir()
    const darwinOsEnv = resolveCrossOsEnv({
      platform: "darwin",
      arch: "arm64",
      homedir: darwinHome,
      env: { PATH: "/opt/bin:/usr/bin:/bin", HOME: darwinHome },
    })
    const cliLogoutArgvs: Array<readonly string[]> = []
    const signedOut = await executeProfileSignOut({
      profile: githubCopilotProfile,
      account: {
        accountId: "acct_copilot_darwin",
        label: "Darwin Copilot",
        recordedAt: "2026-12-21T00:00:00.000Z",
        accountDir: "acct_copilot_darwin",
        oauthBinaryKind: "vendor-cli",
        ownership: { kind: "steward-local" },
      },
      accountDir: join(darwinHome, "acct_copilot_darwin"),
      resolvedBin: "/opt/bin/copilot",
      cwd: "/workspace/sample",
      osEnv: darwinOsEnv,
      baseEnv: { PATH: "/opt/bin:/usr/bin:/bin", HOME: darwinHome },
      runAcpLogout: async () => { throw new Error("copilot logout must not use ACP logout") },
      runCliLogout: async ({ argv }) => { cliLogoutArgvs.push(argv) },
      onCleanupError: () => () => {},
    })
    expect(signedOut).toBe(true)
    expect(cliLogoutArgvs).toEqual([["/opt/bin/copilot", "logout"]])
    const snapshot = extractSessionCatalog({
      sessionId: copilot.sessionNew.sessionId,
      configOptions: options,
      modes: copilot.sessionNew.modes,
    }, "2026-12-21T00:00:00.000Z", githubCopilotProfile)
    expect(snapshot.models).toEqual([])
    expect(snapshot.thinking).toEqual([])
    expect(snapshot.sessionAuthVerified).toBe(true)
    const evidence = buildScopedCatalogEvidence({
      harness: "github-copilot",
      acpBinary: { path: "/opt/bin/github-copilot", version: "1.0.129" },
      authEpoch: 0,
      cwd: "/workspace/sample",
      catalog: snapshot,
    })
    const projected = projectCatalogToProviderModels(githubCopilotProfile, "provider-catalog", evidence)
    expect(projected.catalogSustainable).toBe(true)
    expect(Object.keys(projected.models)).toEqual(["nd-delegate"])
    expect(projected.models["nd-delegate"]?.name).toBe("Auto / Account default")
    expect(projected.models["nd-delegate"]?.status).toBe("active")
    expect(projected.models["nd-delegate"]?.variants).toEqual([])
  })
})
