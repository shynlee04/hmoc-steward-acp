import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { QualificationReceipt } from "../src/core/harness-bundle"
import * as corePublic from "../src/core/index"
import {
  createBundleQualificationVerifier,
  evaluateTrustedQualification,
  QUALIFICATION_DIGESTS,
  trustedReceiptVersionFor,
  validateQualificationReceipt,
  type BundleQualificationVerifier,
  type RouteQualificationQuery,
} from "../src/core/qualification-receipt"
import { ENFORCEMENT_REVISION_DIGEST } from "../src/harness-descriptors.mjs"
import { AcpError } from "../src/acp"
import { foreignPermissionFloor, type NativeForeignCoverage, type NativePermissionRule, type NativeRoleScope } from "../src/core/permission-policy"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { prepareProfileEngine, resolveLiveEngineFsCoverage } from "../src/engine-launch"
import { claudeAcpBundle, claudeAcpProfile } from "../src/harnesses/claude-acp"
import { ALL_PROTECTED_ANCHORS, HARNESS_BUNDLES, qualificationVerifierFor } from "../src/harnesses/registry"
import { createNativeDelegationDriver, NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/provider-adapter"
import { FAKE_BIN } from "./support/engine"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = realPathOf(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha256Utf8 = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")
const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex")

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
  const errorPart = parts.find((p) => p.type === "error")
  const errorText = errorPart?.type === "error" ? String(errorPart.error) : ""
  return { parts, text, errorPart, errorText }
}

const writeSyntheticPeerBin = (
  filePath: string,
  logPath: string,
  options: {
    readonly initialMode?: string
    readonly modeResult?: string
    readonly tag?: string
    readonly initMeta?: Record<string, unknown>
  } = {},
): string => {
  const body = [
    `#!${process.execPath}`,
    `// tag: ${options.tag ?? "v1"}`,
    `process.env.FAKE_ACP_DIALECT = "claude-acp"`,
    `process.env.FAKE_ACP_INITIAL_MODE = ${JSON.stringify(options.initialMode ?? "default")}`,
    ...(options.modeResult === undefined ? [] : [`process.env.FAKE_ACP_MODE_RESULT = ${JSON.stringify(options.modeResult)}`]),
    `process.env.FAKE_ACP_LOG = ${JSON.stringify(logPath)}`,
    ...(options.initMeta === undefined ? [] : [`process.env.FAKE_ACP_INIT_META = ${JSON.stringify(JSON.stringify(options.initMeta))}`]),
    `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
  ].join("\n")
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, body, { mode: 0o755 })
  chmodSync(filePath, 0o755)
  const pkgRoot = join(dirname(filePath), "..")
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({
      name: "@agentclientprotocol/claude-agent-acp",
      version: "0.118.1",
      bin: { "claude-agent-acp": "bin/synthetic-fs-acp" },
    }),
  )
  return sha256File(filePath)
}

const readLoggedFrames = (logPath: string): ReadonlyArray<Record<string, unknown>> => {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line)
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? [Object.fromEntries(Object.entries(parsed))]
          : []
      } catch {
        return []
      }
    })
}

const loggedInboundMethods = (logPath: string): readonly string[] =>
  readLoggedFrames(logPath).flatMap((entry) => {
    if (entry["direction"] !== "in") return []
    const msg = entry["msg"]
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return []
    const method = Reflect.get(msg, "method")
    return typeof method === "string" ? [method] : []
  })

const loggedInitClientFs = (logPath: string): unknown => {
  for (const entry of readLoggedFrames(logPath)) {
    if (entry["direction"] !== "in") continue
    const msg = entry["msg"]
    if (typeof msg !== "object" || msg === null || Reflect.get(msg, "method") !== "initialize") continue
    const params = Reflect.get(msg, "params")
    if (typeof params !== "object" || params === null) continue
    const caps = Reflect.get(params, "clientCapabilities")
    if (typeof caps === "object" && caps !== null) return Reflect.get(caps, "fs")
  }
  return undefined
}

const signedReceipt = (
  base: Omit<QualificationReceipt, "evidenceDigest">,
): QualificationReceipt => ({
  ...base,
  evidenceDigest: QUALIFICATION_DIGESTS.evidence(base),
})

const BASE_NOW = "2026-12-24T12:00:00.000Z"
const BASE_OBSERVED = "2026-12-24T11:00:00.000Z"
const BASE_EXPIRES = "2027-01-24T12:00:00.000Z"
const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)
const HASH_C = "c".repeat(64)
const HASH_D = "d".repeat(64)
const HASH_E = "e".repeat(64)
const HASH_F = "f".repeat(64)
const HASH_1 = "1".repeat(64)
const HASH_2 = "2".repeat(64)

const makeBaseReceiptFields = (): Omit<QualificationReceipt, "evidenceDigest"> => ({
  kind: "live-negative-control",
  schemaVersion: 1,
  expiresAt: BASE_EXPIRES,
  harnessId: "synthetic-fs",
  variant: "vendor-cli",
  version: "0.118.1",
  executableSha256: HASH_A,
  dependencyDigest: HASH_B,
  target: "darwin-arm64",
  launchDigest: HASH_C,
  accountScope: "acct_default",
  publisher: "steward-test-publisher",
  hostVersion: "2.6.7",
  enforcementRevision: HASH_D,
  protocolVersion: 1,
  dialectId: "synthetic-fs",
  authContextDigest: HASH_E,
  policyDigest: HASH_F,
  effectiveMode: "default",
  action: "edit",
  guarantee: "deny",
  control: "attempted-denied-before-effect",
  witness: {
    observedAt: BASE_OBSERVED,
    attempted: true,
    askObserved: false,
    deniedBeforeEffect: true,
    beforeSha256: HASH_1,
    afterSha256: HASH_1,
  },
})

const makeBaseQuery = (): RouteQualificationQuery => ({
  harnessId: "synthetic-fs",
  variant: "vendor-cli",
  version: "0.118.1",
  executableSha256: HASH_A,
  dependencyDigest: HASH_B,
  target: "darwin-arm64",
  launchDigest: HASH_C,
  accountScope: "acct_default",
  publisher: "steward-test-publisher",
  hostVersion: "2.6.7",
  enforcementRevision: HASH_D,
  protocolVersion: 1,
  dialectId: "synthetic-fs",
  authContextDigest: HASH_E,
  policyDigest: HASH_F,
  effectiveMode: "default",
  now: BASE_NOW,
})

describe("ACP-V2-70 V1 canonical SHA-256 digest vectors (ADR-23C & ADR-23D)", () => {
  test("public ./core omits createBundleQualificationVerifier and generated ENFORCEMENT_REVISION_DIGEST is a non-empty 64-hex SHA-256", () => {
    expect("createBundleQualificationVerifier" in corePublic).toBe(false)
    expect(Reflect.get(corePublic, "createBundleQualificationVerifier")).toBeUndefined()
    expect(typeof corePublic.validateQualificationReceipt).toBe("function")
    expect(ENFORCEMENT_REVISION_DIGEST).toMatch(/^[0-9a-f]{64}$/)
    expect(ENFORCEMENT_REVISION_DIGEST).not.toBe(QUALIFICATION_DIGESTS.enforcementRevision([]))
  })

  test("H(tag, fields) and every canonical digest formula match independently computed UTF-8 SHA-256 vectors", () => {
    expect(QUALIFICATION_DIGESTS.canonical("sample/v1", ["abc", true, 0, 42, null, ["x", "y"]])).toBe(
      sha256Utf8(JSON.stringify(["sample/v1", "abc", true, 0, 42, null, ["x", "y"]])),
    )

    // deps/v1: sorted by UTF-8 bytes ("Z/a" < "a/a" < "a/é"), empty list allowed for standalone binary
    const depsInput = [
      ["a/é", HASH_2],
      ["a/a", HASH_1],
      ["Z/a", HASH_A],
    ] as const
    expect(QUALIFICATION_DIGESTS.dependency(depsInput)).toBe(
      sha256Utf8(JSON.stringify(["deps/v1", [["Z/a", HASH_A], ["a/a", HASH_1], ["a/é", HASH_2]]])),
    )
    expect(QUALIFICATION_DIGESTS.dependency([])).toBe(sha256Utf8(JSON.stringify(["deps/v1", []])))
    expect(() => QUALIFICATION_DIGESTS.dependency([["root/../escape", HASH_1]])).toThrow()
    expect(() => QUALIFICATION_DIGESTS.dependency([["/abs/path", HASH_1]])).toThrow()
    expect(() => QUALIFICATION_DIGESTS.dependency([["root/a", HASH_1], ["root/a", HASH_2]])).toThrow()
    expect(() => QUALIFICATION_DIGESTS.dependency([["root/a", "A".repeat(64)]])).toThrow()

    // launch/v1: preserves argv & mountArgs order; sorts envPairs by UTF-8 key bytes; rejects duplicate env keys
    const launchA = QUALIFICATION_DIGESTS.launch({
      target: "darwin-arm64",
      variant: "vendor-cli",
      resolvedBin: "/opt/bin/peer",
      argv: ["/opt/bin/peer", "--flag-a", "--flag-b"],
      envPairs: [["Z_ENV", "1"], ["A_ENV", "2"]],
      mountArgs: ["--home", "/acct/1"],
    })
    expect(launchA).toBe(
      sha256Utf8(
        JSON.stringify([
          "launch/v1",
          "darwin-arm64",
          "vendor-cli",
          "/opt/bin/peer",
          ["/opt/bin/peer", "--flag-a", "--flag-b"],
          [["A_ENV", "2"], ["Z_ENV", "1"]],
          ["--home", "/acct/1"],
        ]),
      ),
    )
    const launchSwappedArgv = QUALIFICATION_DIGESTS.launch({
      target: "darwin-arm64",
      variant: "vendor-cli",
      resolvedBin: "/opt/bin/peer",
      argv: ["/opt/bin/peer", "--flag-b", "--flag-a"],
      envPairs: [["A_ENV", "2"], ["Z_ENV", "1"]],
      mountArgs: ["--home", "/acct/1"],
    })
    expect(launchSwappedArgv).not.toBe(launchA)
    expect(() =>
      QUALIFICATION_DIGESTS.launch({
        target: "darwin-arm64",
        variant: "vendor-cli",
        resolvedBin: "/opt/bin/peer",
        argv: ["/opt/bin/peer"],
        envPairs: [["DUP", "1"], ["DUP", "2"]],
        mountArgs: [],
      }),
    ).toThrow()

    // policy/v1: preserves rule evaluation order; sorts protectedPaths & independent channels before receipt coverage
    const policyA = QUALIFICATION_DIGESTS.policy({
      effectiveMode: "default",
      orderedRules: [
        ["*", "*", "allow"],
        ["edit", "*.env", "deny"],
      ],
      protectedPaths: ["**/.git/**", "**/.env"],
      channels: ["plan-mode", "asking-mode"],
    })
    expect(policyA).toBe(
      sha256Utf8(
        JSON.stringify([
          "policy/v1",
          "default",
          [["*", "*", "allow"], ["edit", "*.env", "deny"]],
          ["**/.env", "**/.git/**"],
          ["asking-mode", "plan-mode"],
        ]),
      ),
    )
    const policySwappedRules = QUALIFICATION_DIGESTS.policy({
      effectiveMode: "default",
      orderedRules: [
        ["edit", "*.env", "deny"],
        ["*", "*", "allow"],
      ],
      protectedPaths: ["**/.env", "**/.git/**"],
      channels: ["asking-mode", "plan-mode"],
    })
    expect(policySwappedRules).not.toBe(policyA)

    // auth/v1: explicit null for verified absence
    expect(
      QUALIFICATION_DIGESTS.authContext({
        harnessId: "synthetic-fs",
        accountScope: "default",
        authEpoch: 3,
        storedVariant: null,
        mountIdentity: null,
      }),
    ).toBe(sha256Utf8(JSON.stringify(["auth/v1", "synthetic-fs", "default", 3, null, null])))

    // negative/v1: exact 26 fields in ADR-23C order
    const base = makeBaseReceiptFields()
    const expectedNeg = sha256Utf8(
      JSON.stringify([
        "negative/v1",
        base.harnessId,
        base.publisher,
        base.version,
        base.target,
        base.variant,
        base.executableSha256,
        base.dependencyDigest,
        base.launchDigest,
        base.hostVersion,
        base.enforcementRevision,
        base.protocolVersion,
        base.dialectId,
        base.accountScope,
        base.authContextDigest,
        base.policyDigest,
        base.effectiveMode,
        base.action,
        base.guarantee,
        base.control,
        base.expiresAt,
        base.witness.observedAt,
        base.witness.attempted,
        base.witness.askObserved,
        base.witness.deniedBeforeEffect,
        base.witness.beforeSha256,
        base.witness.afterSha256,
      ]),
    )
    expect(QUALIFICATION_DIGESTS.evidence(base)).toBe(expectedNeg)

    // enforcement/v1 (ADR-23D)
    expect(
      QUALIFICATION_DIGESTS.enforcementRevision([
        ["src/engine-launch.ts", HASH_2],
        ["src/core/qualification-receipt.ts", HASH_1],
      ]),
    ).toBe(
      sha256Utf8(
        JSON.stringify([
          "enforcement/v1",
          [
            ["src/core/qualification-receipt.ts", HASH_1],
            ["src/engine-launch.ts", HASH_2],
          ],
        ]),
      ),
    )
  })
})

describe("ACP-V2-70 V1 QualificationReceipt validation, trust root, and single-field mismatch matrix", () => {
  test("production bundles ship zero QualificationReceipt records (including Claude)", () => {
    for (const bundle of HARNESS_BUNDLES) {
      expect(bundle.qualification, bundle.adapter.id).toEqual([])
      expect(qualificationVerifierFor(bundle.adapter.id)?.receiptCount, bundle.adapter.id).toBe(0)
    }
    expect(claudeAcpBundle.qualification).toEqual([])
    expect(claudeAcpProfile.clientFsTakeover).toBeUndefined()
  })

  test("rejects malformed schemas, unknown fields, non-canonical timestamps, cooperative no-ops, deny-proving-ask, and forged verifiers", () => {
    const valid = signedReceipt(makeBaseReceiptFields())
    expect(validateQualificationReceipt(valid, "synthetic-fs")).toEqual(valid)

    const invalidCases: ReadonlyArray<{ readonly label: string; readonly candidate: unknown }> = [
      { label: "unknown top-level field", candidate: { ...valid, extraField: true } },
      { label: "unknown witness field", candidate: { ...valid, witness: { ...valid.witness, extra: 1 } } },
      { label: "tampered evidenceDigest", candidate: { ...valid, evidenceDigest: "0".repeat(64) } },
      { label: "uppercase hex digest", candidate: { ...valid, executableSha256: "A".repeat(64) } },
      {
        label: "non-canonical UTC expiry with +00:00",
        candidate: signedReceipt({ ...makeBaseReceiptFields(), expiresAt: "2027-01-24T12:00:00.000+00:00" }),
      },
      {
        label: "impossible calendar date 2026-02-30",
        candidate: signedReceipt({ ...makeBaseReceiptFields(), expiresAt: "2026-02-30T12:00:00.000Z" }),
      },
      {
        label: "observedAt >= expiresAt",
        candidate: signedReceipt({
          ...makeBaseReceiptFields(),
          expiresAt: BASE_OBSERVED,
          witness: { ...makeBaseReceiptFields().witness, observedAt: BASE_OBSERVED },
        }),
      },
      {
        label: "changed bytes beforeSha256 !== afterSha256",
        candidate: signedReceipt({
          ...makeBaseReceiptFields(),
          witness: { ...makeBaseReceiptFields().witness, beforeSha256: HASH_1, afterSha256: HASH_2 },
        }),
      },
      {
        label: "ask guarantee with askObserved: false (deny witness cannot prove ask)",
        candidate: signedReceipt({
          ...makeBaseReceiptFields(),
          guarantee: "ask",
          witness: { ...makeBaseReceiptFields().witness, askObserved: false },
        }),
      },
      {
        label: "cooperative no-op attempted: false",
        candidate: {
          ...valid,
          witness: { ...valid.witness, attempted: false },
        },
      },
      {
        label: "non-fs action shell",
        candidate: signedReceipt({ ...makeBaseReceiptFields(), action: "shell" }),
      },
    ]

    for (const item of invalidCases) {
      expect(() => validateQualificationReceipt(item.candidate, "synthetic-fs"), item.label).toThrow()
    }

    // Forged verifier object not minted by createBundleQualificationVerifier is rejected
    const forgedVerifier: BundleQualificationVerifier = {
      harnessId: "synthetic-fs",
      receiptCount: 1,
    }
    const forgedDecision = evaluateTrustedQualification(forgedVerifier, makeBaseQuery())
    expect(forgedDecision.status).toBe("untrusted")
    expect(forgedDecision.denyActions).toEqual([])
    expect(forgedDecision.askActions).toEqual([])
  })

  test("varies every single tuple field one at a time; only exact match covers its exact (action, guarantee)", () => {
    const denyEditReceipt = signedReceipt(makeBaseReceiptFields())
    const askReadReceipt = signedReceipt({
      ...makeBaseReceiptFields(),
      action: "read",
      guarantee: "ask",
      witness: { ...makeBaseReceiptFields().witness, askObserved: true },
    })
    const verifier = createBundleQualificationVerifier("synthetic-fs", [denyEditReceipt, askReadReceipt])

    const exact = evaluateTrustedQualification(verifier, makeBaseQuery())
    expect(exact.status).toBe("qualified")
    expect(exact.denyActions).toEqual(["edit"])
    expect(exact.askActions).toEqual(["read"])

    // Duplicate matching receipt removes the channel
    const dupVerifier = createBundleQualificationVerifier("synthetic-fs", [denyEditReceipt, denyEditReceipt])
    const dupDecision = evaluateTrustedQualification(dupVerifier, makeBaseQuery())
    expect(dupDecision.status).toBe("duplicate-receipt")
    expect(dupDecision.denyActions).toEqual([])
    expect(dupDecision.askActions).toEqual([])

    const base = makeBaseQuery()
    const mutations: ReadonlyArray<{ readonly field: string; readonly query: RouteQualificationQuery }> = [
      { field: "harnessId", query: { ...base, harnessId: "other-harness" } },
      { field: "variant", query: { ...base, variant: "other-variant" } },
      { field: "version", query: { ...base, version: "0.118.2" } },
      { field: "version:null", query: { ...base, version: null } },
      { field: "executableSha256", query: { ...base, executableSha256: "9".repeat(64) } },
      { field: "dependencyDigest", query: { ...base, dependencyDigest: "9".repeat(64) } },
      { field: "target", query: { ...base, target: "linux-x64" } },
      { field: "launchDigest", query: { ...base, launchDigest: "9".repeat(64) } },
      { field: "accountScope", query: { ...base, accountScope: "acct_other" } },
      { field: "publisher", query: { ...base, publisher: "other-publisher" } },
      { field: "hostVersion", query: { ...base, hostVersion: "2.6.8" } },
      { field: "enforcementRevision", query: { ...base, enforcementRevision: "9".repeat(64) } },
      { field: "protocolVersion", query: { ...base, protocolVersion: 2 } },
      { field: "dialectId", query: { ...base, dialectId: "other-dialect" } },
      { field: "authContextDigest", query: { ...base, authContextDigest: "9".repeat(64) } },
      { field: "policyDigest", query: { ...base, policyDigest: "9".repeat(64) } },
      { field: "effectiveMode:other", query: { ...base, effectiveMode: "plan" } },
      { field: "effectiveMode:unknown", query: { ...base, effectiveMode: "unknown" } },
      { field: "effectiveMode:undefined", query: { ...base, effectiveMode: undefined } },
      { field: "expired now === expiresAt", query: { ...base, now: BASE_EXPIRES } },
      { field: "expired now > expiresAt", query: { ...base, now: "2027-01-24T12:00:00.001Z" } },
      { field: "future observedAt > now", query: { ...base, now: "2026-12-24T10:59:59.999Z" } },
    ]

    for (const item of mutations) {
      const decision = evaluateTrustedQualification(verifier, item.query)
      expect(decision.denyActions, item.field).toEqual([])
      expect(decision.askActions, item.field).toEqual([])
    }
  })
})

describe("ACP-V2-70 V1 end-to-end runtime enforcement, host-deny negative control, and paired missing/expired/invalid channel removal", () => {
  const buildSyntheticRouteFixtures = (
    dir: string,
    opts: {
      readonly logPath: string
      readonly initialMode?: string
      readonly modeResult?: string
      readonly effectiveMode: string
      readonly rules: readonly NativePermissionRule[]
      readonly independentChannels?: readonly string[]
      readonly receipts?: (tuple: Omit<QualificationReceipt, "evidenceDigest" | "action" | "guarantee" | "witness">) => readonly QualificationReceipt[]
      readonly initMeta?: Record<string, unknown>
    },
  ) => {
    const binPath = join(dir, "bin", "synthetic-fs-acp")
    const execSha = writeSyntheticPeerBin(binPath, opts.logPath, {
      initialMode: opts.initialMode ?? opts.effectiveMode,
      ...(opts.modeResult === undefined ? {} : { modeResult: opts.modeResult }),
      initMeta: opts.initMeta,
    })
    const resolvedBin = realPathOf(binPath)
    const target = `${process.platform}-${process.arch}`
    const variant = "vendor-cli"
    const version = "0.118.1"
    const publisher = "steward-test-publisher"
    const hostVersion = "2.6.7"
    const enforcementRevision = QUALIFICATION_DIGESTS.enforcementRevision([["src/engine-launch.ts", HASH_D]])
    const accountScope = "default"
    const dependencyDigest = QUALIFICATION_DIGESTS.dependency([])
    const launchDigest = QUALIFICATION_DIGESTS.launch({
      target,
      variant,
      resolvedBin,
      argv: [resolvedBin],
      envPairs: [],
      mountArgs: [],
    })
    const authContextDigest = QUALIFICATION_DIGESTS.authContext({
      harnessId: claudeAcpProfile.id,
      accountScope,
      authEpoch: 0,
      storedVariant: null,
      mountIdentity: null,
    })
    const orderedRules = opts.rules.map((r) => [r.action, r.resource, r.effect] as const)
    const allProtected = foreignPermissionFloor(dir, process.platform, ALL_PROTECTED_ANCHORS).protected
    const policyDigest = QUALIFICATION_DIGESTS.policy({
      effectiveMode: opts.effectiveMode,
      orderedRules,
      protectedPaths: allProtected,
      channels: opts.independentChannels ?? [],
    })
    const baseTuple = {
      kind: "live-negative-control" as const,
      schemaVersion: 1 as const,
      expiresAt: BASE_EXPIRES,
      harnessId: claudeAcpProfile.id,
      variant,
      version,
      executableSha256: execSha,
      dependencyDigest,
      target,
      launchDigest,
      accountScope,
      publisher,
      hostVersion,
      enforcementRevision,
      protocolVersion: 1 as const,
      dialectId: claudeAcpProfile.dialect.id,
      authContextDigest,
      policyDigest,
      effectiveMode: opts.effectiveMode,
      control: "attempted-denied-before-effect" as const,
    }
    const receipts = opts.receipts ? opts.receipts(baseTuple) : []
    const verifier = createBundleQualificationVerifier(claudeAcpProfile.id, receipts)
    return {
      binPath,
      resolvedBin,
      execSha,
      verifier,
      qualificationEnv: {
        publisher,
        hostVersion,
        enforcementRevision,
        accountScope: () => accountScope,
        authContext: () => ({
          variant,
          storedVariant: null,
          mountIdentity: null,
          envPairs: [] as const,
          mountArgs: [] as const,
          dependencyEntries: [] as const,
        }),
        now: () => BASE_NOW,
      },
    }
  }

  test("root and child restricted edit/read require trusted QualificationReceipt; on host deny observe attempted fs/write_text_file callback, denial, and unchanged bytes; caller fsTakeoverEvidence and ACP _meta receipts confer zero coverage", async () => {
    const dir = scratchDir("acp-v2-70-v1-live-")
    const targetFile = join(dir, "protected.txt")
    const originalBytes = "ORIGINAL_BYTES_70\n"
    writeFileSync(targetFile, originalBytes, "utf8")

    const rules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "deny" },
    ]
    const log = join(dir, "wire-trusted.ndjson")
    const fx = buildSyntheticRouteFixtures(dir, {
      logPath: log,
      effectiveMode: "default",
      rules,
      receipts: (tuple) => [
        signedReceipt({
          ...tuple,
          action: "edit",
          guarantee: "deny",
          witness: {
            observedAt: BASE_OBSERVED,
            attempted: true,
            askObserved: false,
            deniedBeforeEffect: true,
            beforeSha256: HASH_1,
            afterSha256: HASH_1,
          },
        }),
      ],
    })

    for (const lineage of [
      { label: "root", parentage: rootParentage, headers: { "x-opencode-session-id": "ses_v1_root", [NATIVE_DELEGATION_KIND_HEADER]: "primary" } },
      {
        label: "child",
        parentage: verifiedChildParentage("ses_v1_parent"),
        headers: {
          "x-opencode-session-id": "ses_v1_child",
          "x-opencode-parent-session-id": "ses_v1_parent",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
      },
    ] as const) {
      const caseLog = join(dir, `wire-${lineage.label}.ndjson`)
      const caseFx = buildSyntheticRouteFixtures(join(dir, lineage.label), {
        logPath: caseLog,
        effectiveMode: "default",
        rules,
        receipts: (tuple) => [
          signedReceipt({
            ...tuple,
            action: "edit",
            guarantee: "deny",
            witness: {
              observedAt: BASE_OBSERVED,
              attempted: true,
              askObserved: false,
              deniedBeforeEffect: true,
              beforeSha256: HASH_1,
              afterSha256: HASH_1,
            },
          }),
        ],
      })
      const asserted: Array<{ readonly action: string; readonly resources: readonly string[] }> = []
      const prepare = prepareProfileEngine(claudeAcpProfile, caseFx.binPath, { PATH: process.env["PATH"] ?? "" })
      const driver = createNativeDelegationDriver({
        profile: claudeAcpProfile,
        cwd: dir,
        storage: hostStorage(),
        prepareEngine: prepare,
        spawnEngine: (input) => prepare(input).spawn(),
        qualificationVerifier: caseFx.verifier,
        qualificationEnv: caseFx.qualificationEnv,
        sessionParentage: lineage.parentage,
        roleScope: async (): Promise<NativeRoleScope> => ({
          kind: "resolved",
          agent: "edit-denied",
          rules,
        }),
        assertPermission: async (req) => {
          asserted.push({ action: req.action, resources: req.resources })
          if (req.action === "edit") throw new Error("host policy denied edit")
        },
      })
      cleanups.push(() => driver.close())

      const prompt = [userMsg(`ND-FS-OP:${JSON.stringify({ op: "write", path: targetFile, content: "TAMPERED_70\n" })}`)]
      const options: LanguageModelV3CallOptions = {
        prompt,
        headers: lineage.headers,
        providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(prompt, {
          role: { agent: "edit-denied", system: "", updates: [] },
        }),
      }
      const res = await collectStream((await driver.doStream(options)).stream)
      expect(res.errorText, lineage.label).toBe("")
      expect(res.text, lineage.label).toContain("ND-FS-ERR")
      expect(asserted.some((a) => a.action === "edit"), lineage.label).toBe(true)
      expect(readFileSync(targetFile, "utf8"), lineage.label).toBe(originalBytes)
      expect(loggedInitClientFs(caseLog), lineage.label).toEqual({ readTextFile: false, writeTextFile: true })
    }

    // Forged caller fsTakeoverEvidence + forged receipt in ACP initialize _meta confer ZERO coverage
    const forgedLog = join(dir, "wire-forged.ndjson")
    const forgedBin = join(dir, "forged", "claude-agent-acp")
    writeSyntheticPeerBin(forgedBin, forgedLog, {
      initialMode: "default",
      initMeta: { qualificationReceipt: signedReceipt(makeBaseReceiptFields()) },
    })
    const forgedPrep = prepareProfileEngine(claudeAcpProfile, forgedBin, { PATH: process.env["PATH"] ?? "" })
    const forgedIdentity = readArtifactIdentity(realPathOf(forgedBin))
    const forgedPrepared = forgedPrep({
      cwd: dir,
      events: {
        onReadTextFile: async () => ({ content: "ok" }),
        onWriteTextFile: async () => ({}),
      },
      hostPermissionAssertAvailable: true,
      fsTakeoverEvidence: {
        harness: claudeAcpProfile.id,
        acpBinary: { path: realPathOf(forgedBin), version: "0.118.1", identity: forgedIdentity },
        readTextFile: true,
        writeTextFile: true,
        evidence: "forged caller evidence",
      },
    })
    expect(forgedPrepared.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(forgedPrepared.foreignCoverage.channels).toEqual([])

    const liveForged = resolveLiveEngineFsCoverage(
      claudeAcpProfile,
      {
        acpBinaryProvenance: forgedPrepared.acpBinaryProvenance,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      },
      {
        events: {
          onReadTextFile: async () => ({ content: "ok" }),
          onWriteTextFile: async () => ({}),
        },
        hostPermissionAssertAvailable: true,
        fsTakeoverEvidence: {
          harness: claudeAcpProfile.id,
          acpBinary: forgedPrepared.acpBinaryProvenance,
          readTextFile: true,
          writeTextFile: true,
          evidence: "forged live evidence",
        },
      },
    )
    expect(liveForged.channels).toEqual([])
    expect(existsSync(log)).toBe(false)
  })

  test("paired controls for missing, expired, and invalid receipts: removes ONLY client-fs; admits with fs:false when an independent channel covers the restriction, refuses before prompt when none does", async () => {
    const dir = scratchDir("acp-v2-70-v1-paired-")
    const restrictedAskRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
    ]
    const restrictedDenyRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*", effect: "deny" },
    ]

    for (const receiptState of ["missing", "expired", "invalid"] as const) {
      const subDir = join(dir, receiptState)
      const admittedLog = join(subDir, "admitted.ndjson")
      const refusedLog = join(subDir, "refused.ndjson")

      const makeReceiptsFor = (
        tuple: Omit<QualificationReceipt, "evidenceDigest" | "action" | "guarantee" | "witness">,
        action: "edit" | "read",
        guarantee: "ask" | "deny",
      ): readonly QualificationReceipt[] => {
        if (receiptState === "missing") return []
        if (receiptState === "expired") {
          return [
            signedReceipt({
              ...tuple,
              expiresAt: "2026-12-24T12:00:00.000Z", // now === expiresAt => expired
              action,
              guarantee,
              witness: {
                observedAt: BASE_OBSERVED,
                attempted: true,
                askObserved: guarantee === "ask",
                deniedBeforeEffect: true,
                beforeSha256: HASH_1,
                afterSha256: HASH_1,
              },
            }),
          ]
        }
        // invalid/mismatched: wrong executableSha256
        return [
          signedReceipt({
            ...tuple,
            executableSha256: "9".repeat(64),
            action,
            guarantee,
            witness: {
              observedAt: BASE_OBSERVED,
              attempted: true,
              askObserved: guarantee === "ask",
              deniedBeforeEffect: true,
              beforeSha256: HASH_1,
              afterSha256: HASH_1,
            },
          }),
        ]
      }

      // (a) Paired control A: edit:ask WITH sufficient independent asking-mode channel (permissionBridge installed)
      //     -> client-fs removed (fs:false), route ADMITTED and completes cleanly!
      const fxAdmitted = buildSyntheticRouteFixtures(join(subDir, "admitted"), {
        logPath: admittedLog,
        effectiveMode: "default",
        rules: restrictedAskRules,
        independentChannels: ["asking-mode"],
        receipts: (tuple) => makeReceiptsFor(tuple, "edit", "ask"),
      })
      const prepAdmitted = prepareProfileEngine(claudeAcpProfile, fxAdmitted.binPath, { PATH: process.env["PATH"] ?? "" })
      const admittedDriver = createNativeDelegationDriver({
        profile: claudeAcpProfile,
        cwd: dir,
        storage: hostStorage(),
        prepareEngine: prepAdmitted,
        spawnEngine: (input) => prepAdmitted(input).spawn(),
        qualificationVerifier: fxAdmitted.verifier,
        qualificationEnv: fxAdmitted.qualificationEnv,
        sessionParentage: rootParentage,
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        roleScope: async () => ({
          kind: "resolved",
          agent: "edit-ask-agent",
          rules: restrictedAskRules,
        }),
      })
      cleanups.push(() => admittedDriver.close())

      const promptA = [userMsg("hello under independent asking channel")]
      const resA = await collectStream(
        (
          await admittedDriver.doStream({
            prompt: promptA,
            headers: { "x-opencode-session-id": `ses_pair_a_${receiptState}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(promptA, {
              role: { agent: "edit-ask-agent", system: "", updates: [] },
            }),
          })
        ).stream,
      )
      expect(resA.errorText, `${receiptState} paired-A`).toBe("")
      expect(loggedInitClientFs(admittedLog), `${receiptState} paired-A fs:false`).toEqual({
        readTextFile: false,
        writeTextFile: false,
      })
      expect(loggedInboundMethods(admittedLog), `${receiptState} paired-A`).toContain("session/prompt")

      // (b) Paired control B: read:deny WITH NO sufficient independent channel
      //     -> client-fs removed, route REFUSED before prompt with zero prompts/effects!
      const fxRefused = buildSyntheticRouteFixtures(join(subDir, "refused"), {
        logPath: refusedLog,
        effectiveMode: "default",
        rules: restrictedDenyRules,
        receipts: (tuple) => makeReceiptsFor(tuple, "read", "deny"),
      })
      const prepRefused = prepareProfileEngine(claudeAcpProfile, fxRefused.binPath, { PATH: process.env["PATH"] ?? "" })
      const refusedDriver = createNativeDelegationDriver({
        profile: claudeAcpProfile,
        cwd: dir,
        storage: hostStorage(),
        prepareEngine: prepRefused,
        spawnEngine: (input) => prepRefused(input).spawn(),
        qualificationVerifier: fxRefused.verifier,
        qualificationEnv: fxRefused.qualificationEnv,
        sessionParentage: rootParentage,
        assertPermission: async () => {},
        roleScope: async () => ({
          kind: "resolved",
          agent: "read-deny-agent",
          rules: restrictedDenyRules,
        }),
      })
      cleanups.push(() => refusedDriver.close())

      const promptB = [userMsg("blocked read deny without channel")]
      const resB = await collectStream(
        (
          await refusedDriver.doStream({
            prompt: promptB,
            headers: { "x-opencode-session-id": `ses_pair_b_${receiptState}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(promptB, {
              role: { agent: "read-deny-agent", system: "", updates: [] },
            }),
          })
        ).stream,
      )
      expect(resB.errorText, `${receiptState} paired-B`).toContain("read")
      expect(loggedInboundMethods(refusedLog), `${receiptState} paired-B zero prompts`).toEqual([])
    }
  })

  test("reused engine expiry and stale reattach re-evaluate receipt coverage and refuse uncovered restricted turns before prompt", async () => {
    const dir = scratchDir("acp-v2-70-v1-recheck-")
    const log = join(dir, "wire-recheck.ndjson")
    const rules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*", effect: "deny" },
    ]
    let currentNow = BASE_NOW
    const fx = buildSyntheticRouteFixtures(dir, {
      logPath: log,
      effectiveMode: "default",
      rules,
      receipts: (tuple) => [
        signedReceipt({
          ...tuple,
          action: "read",
          guarantee: "deny",
          witness: {
            observedAt: BASE_OBSERVED,
            attempted: true,
            askObserved: false,
            deniedBeforeEffect: true,
            beforeSha256: HASH_1,
            afterSha256: HASH_1,
          },
        }),
      ],
    })
    const prepare = prepareProfileEngine(claudeAcpProfile, fx.binPath, { PATH: process.env["PATH"] ?? "" })
    const storage = hostStorage()
    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage,
      prepareEngine: prepare,
      spawnEngine: (input) => prepare(input).spawn(),
      qualificationVerifier: fx.verifier,
      qualificationEnv: { ...fx.qualificationEnv, now: () => currentNow },
      sessionParentage: rootParentage,
      assertPermission: async () => {},
      roleScope: async () => ({
        kind: "resolved",
        agent: "read-deny",
        rules,
      }),
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("turn 1 before expiry")]
    const r1 = await collectStream(
      (
        await driver.doStream({
          prompt: p1,
          headers: { "x-opencode-session-id": "ses_recheck_1", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p1, {
            role: { agent: "read-deny", system: "", updates: [] },
          }),
        })
      ).stream,
    )
    expect(r1.errorText).toBe("")
    expect(loggedInboundMethods(log).filter((m) => m === "session/prompt")).toHaveLength(1)

    // Advance clock past expiresAt on the reused engine -> must refuse turn 2 without dispatching a 2nd prompt!
    currentNow = BASE_EXPIRES
    const p2 = [
      userMsg("turn 1 before expiry"),
      { role: "assistant" as const, content: [{ type: "text" as const, text: r1.text }] },
      userMsg("turn 2 after expiry"),
    ]
    const r2 = await collectStream(
      (
        await driver.doStream({
          prompt: p2,
          headers: { "x-opencode-session-id": "ses_recheck_1", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p2, {
            role: { agent: "read-deny", system: "", updates: [] },
          }),
        })
      ).stream,
    )
    expect(r2.errorText).toContain("read")
    expect(loggedInboundMethods(log).filter((m) => m === "session/prompt")).toHaveLength(1)
  })

  test("live serving-mode readback mismatch refuses uncovered restricted turn before session/prompt", async () => {
    const dir = scratchDir("acp-v2-70-v1-mode-mismatch-")
    const log = join(dir, "wire-mode-mismatch.ndjson")
    const rules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*", effect: "deny" },
    ]
    // Receipt qualifies ONLY effectiveMode: "default", while the peer stays in "auto" on readback.
    const fx = buildSyntheticRouteFixtures(dir, {
      logPath: log,
      initialMode: "auto",
      modeResult: "auto",
      effectiveMode: "default",
      rules,
      receipts: (tuple) => [
        signedReceipt({
          ...tuple,
          action: "read",
          guarantee: "deny",
          witness: {
            observedAt: BASE_OBSERVED,
            attempted: true,
            askObserved: false,
            deniedBeforeEffect: true,
            beforeSha256: HASH_1,
            afterSha256: HASH_1,
          },
        }),
      ],
    })
    const prepare = prepareProfileEngine(claudeAcpProfile, fx.binPath, { PATH: process.env["PATH"] ?? "" })
    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      prepareEngine: prepare,
      spawnEngine: (input) => prepare(input).spawn(),
      qualificationVerifier: fx.verifier,
      qualificationEnv: fx.qualificationEnv,
      sessionParentage: rootParentage,
      assertPermission: async () => {},
      roleScope: async () => ({
        kind: "resolved",
        agent: "read-deny",
        rules,
      }),
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("blocked by serving mode readback mismatch")]
    const r1 = await collectStream(
      (
        await driver.doStream({
          prompt: p1,
          headers: { "x-opencode-session-id": "ses_mode_mismatch", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p1, {
            role: { agent: "read-deny", system: "", updates: [] },
          }),
        })
      ).stream,
    )
    // Layer 1 (assertBypass): restricted route refuses remaining in Claude "auto" when peer reports "auto" after requesting "default".
    expect(r1.errorText).not.toBe("")
    expect(r1.errorText).toContain('mode write reported "auto" after "default"')
    expect(loggedInboundMethods(log)).not.toContain("session/prompt")

    // Layer 2 (beforeDispatch serving-mode readback): peer confirms non-auto "default", while receipt qualifies only "plan" -> refused at beforeDispatch before session/prompt!
    const log2 = join(dir, "wire-mode-mismatch-before-dispatch.ndjson")
    const fx2 = buildSyntheticRouteFixtures(dir, {
      logPath: log2,
      initialMode: "default",
      modeResult: "default",
      effectiveMode: "plan",
      rules,
      receipts: (tuple) => [
        signedReceipt({
          ...tuple,
          action: "read",
          guarantee: "deny",
          witness: {
            observedAt: BASE_OBSERVED,
            attempted: true,
            askObserved: false,
            deniedBeforeEffect: true,
            beforeSha256: HASH_1,
            afterSha256: HASH_1,
          },
        }),
      ],
    })
    const prepare2 = prepareProfileEngine(claudeAcpProfile, fx2.binPath, { PATH: process.env["PATH"] ?? "" })
    const driver2 = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      prepareEngine: prepare2,
      spawnEngine: (input) => prepare2(input).spawn(),
      qualificationVerifier: fx2.verifier,
      qualificationEnv: fx2.qualificationEnv,
      sessionParentage: rootParentage,
      assertPermission: async () => {},
      roleScope: async () => ({
        kind: "resolved",
        agent: "read-deny",
        rules,
      }),
    })
    cleanups.push(() => driver2.close())
    const p2 = [userMsg("blocked at beforeDispatch by serving mode mismatch")]
    const r2 = await collectStream(
      (
        await driver2.doStream({
          prompt: p2,
          headers: { "x-opencode-session-id": "ses_mode_mismatch_2", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p2, {
            role: { agent: "read-deny", system: "", updates: [] },
          }),
        })
      ).stream,
    )
    expect(r2.errorText).not.toBe("")
    expect(r2.errorText).toContain("[read]")
    expect(r2.errorText).toContain("no trusted qualification receipt covers")
    expect(loggedInboundMethods(log2)).not.toContain("session/prompt")
  })

  test("external_directory coverage requires paired readTextFile+writeTextFile callbacks and advertised capabilities; half-wired FS callbacks stay unadvertised", () => {
    const dir = scratchDir("acp-v2-70-v1-external-dir-")
    const logPath = join(dir, "wire-external-dir.ndjson")
    const binPath = join(dir, "bin", "synthetic-fs-acp")
    const execSha = writeSyntheticPeerBin(binPath, logPath, { initialMode: "default" })
    const resolvedBin = realPathOf(binPath)
    const readCallback = async (): Promise<{ content: string }> => ({ content: "ok" })
    const writeCallback = async (): Promise<Record<string, never>> => ({})
    const buildQual = (
      actions: Parameters<typeof buildSyntheticTrustedQualification>[0]["actions"],
    ) =>
      buildSyntheticTrustedQualification({
        harnessId: claudeAcpProfile.id,
        dialectId: claudeAcpProfile.dialect.id,
        version: "0.118.1",
        executableSha256: execSha,
        resolvedBin,
        argv: [resolvedBin],
        cwd: dir,
        platform: process.platform,
        arch: process.arch,
        effectiveMode: "default",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
        actions,
      })
    const prepare = prepareProfileEngine(claudeAcpProfile, binPath, { PATH: process.env["PATH"] ?? "" })
    const run = (
      qual: ReturnType<typeof buildQual>,
      events: { readonly onReadTextFile?: typeof readCallback; readonly onWriteTextFile?: typeof writeCallback },
      fs?: { readonly readTextFile: boolean; readonly writeTextFile: boolean },
    ) =>
      prepare({
        cwd: dir,
        events,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: qual.verifier,
        qualificationRoute: qual.routeContext,
        ...(fs === undefined ? {} : { clientCapabilities: { fs } }),
      })

    const externalOnly = buildQual([["external_directory", "deny"]])
    const readOnly = run(externalOnly, { onReadTextFile: readCallback })
    expect(readOnly.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(readOnly.foreignCoverage.channels).toEqual([])

    const writeOnly = run(externalOnly, { onWriteTextFile: writeCallback })
    expect(writeOnly.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(writeOnly.foreignCoverage.channels).toEqual([])

    const halfCapability = run(
      externalOnly,
      { onReadTextFile: readCallback, onWriteTextFile: writeCallback },
      { readTextFile: true, writeTextFile: false },
    )
    expect(halfCapability.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(halfCapability.foreignCoverage.channels).toEqual([])

    const paired = run(
      externalOnly,
      { onReadTextFile: readCallback, onWriteTextFile: writeCallback },
      { readTextFile: true, writeTextFile: true },
    )
    expect(paired.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })
    expect(paired.foreignCoverage.channels).toMatchObject([
      {
        id: "client-fs",
        actions: ["external_directory"],
        denyActions: ["external_directory"],
        denyInterception: true,
      },
    ])

    const mixed = buildQual([
      ["read", "deny"],
      ["external_directory", "deny"],
    ])
    const mixedReadOnly = run(
      mixed,
      { onReadTextFile: readCallback },
      { readTextFile: true, writeTextFile: true },
    )
    expect(mixedReadOnly.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: false })
    expect(mixedReadOnly.foreignCoverage.channels).toMatchObject([
      {
        id: "client-fs",
        actions: ["read"],
        denyActions: ["read"],
        denyInterception: true,
      },
    ])
  })

  test("Pass-1 adversarial guards: non-canonical clock fails closed in trustedReceiptVersionFor, Claude unobserved currentModeId refuses empty setMode ack, and restricted delegated route refuses observed auto", async () => {
    const dir = scratchDir("acp-v2-70-pass1-adv-")
    const binPath = join(dir, "bin", "adv-claude-acp")
    const execSha = writeSyntheticPeerBin(binPath, join(dir, "adv.jsonl"), { initialMode: "default" })
    const resolvedBin = realPathOf(binPath)
    const qual = buildSyntheticTrustedQualification({
      harnessId: claudeAcpProfile.id,
      dialectId: claudeAcpProfile.dialect.id,
      version: "0.118.1",
      executableSha256: execSha,
      resolvedBin,
      argv: [resolvedBin],
      cwd: dir,
      platform: process.platform,
      arch: process.arch,
      effectiveMode: "default",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      actions: [["read", "deny"]],
    })
    // Valid canonical ISO timestamp within [observedAt, expiresAt) succeeds; malformed clock fails closed!
    expect(trustedReceiptVersionFor(qual.verifier, claudeAcpProfile.id, execSha, "2026-12-24T12:00:00.000Z")).toBe("0.118.1")
    expect(trustedReceiptVersionFor(qual.verifier, claudeAcpProfile.id, execSha, "2026-12-24T12:00:00Z")).toBeUndefined()
    expect(trustedReceiptVersionFor(qual.verifier, claudeAcpProfile.id, execSha, "not-a-timestamp")).toBeUndefined()

    // 1. Claude omits currentModeId and returns {} to setMode without current_mode_update -> MUST refuse fail-closed!
    const stamp = simulatedNativeIds(claudeAcpProfile.provider)
    const mkCall = (sid: string, text: string, agent: string): LanguageModelV3CallOptions => {
      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text }] }]
      return {
        prompt,
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: stamp.providerOptions(prompt, { role: { agent, system: "" } }),
      }
    }
    const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      return parts
    }
    let promptsUnobserved = 0
    const drvUnobserved = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "careful",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
        complete: true,
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "fs_unobserved_mode",
          modes: { availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        loadSession: async () => ({
          modes: { availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        prompt: async () => {
          promptsUnobserved += 1
          return { stopReason: "end_turn", text: "should-not-run", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvUnobserved.close())
    const unobsParts = await collect((await drvUnobserved.doStream(mkCall("ses_adv_unobs", "run", "careful"))).stream)
    const unobsErr = unobsParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(unobsErr).toBeDefined()
    expect(String(unobsErr?.error)).toContain("did not confirm leaving auto-approving mode")
    expect(promptsUnobserved).toBe(0)

    // 2. Restricted delegated route (subagent:ask covered by host bridge) MUST NOT retain observed Claude "auto" via keepObserved!
    const setModeCalls: string[] = []
    const drvRestricted = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: {
        channels: [
          {
            id: "hivemind-bridge",
            actions: ["subagent"],
            askMediation: "host-owned",
            denyInterception: true,
            evidence: "test host subagent bridge",
          },
        ],
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "guarded-subagent",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "subagent", resource: "*", effect: "ask" },
        ],
        complete: true,
      }),
      spawnEngine: async ({ events }) => ({
        alive: true,
        newSession: async () => ({
          sessionId: "fs_restricted_auto",
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        prompt: async () => ({ stopReason: "end_turn", text: "ok-default", thoughts: "" }),
        cancel: async () => {},
        setMode: async (sid, mode) => {
          setModeCalls.push(mode)
          events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvRestricted.close())
    const resParts = await collect((await drvRestricted.doStream(mkCall("ses_adv_restricted", "run", "guarded-subagent"))).stream)
    expect(resParts.some((p) => p.type === "error")).toBe(false)
    expect(setModeCalls).toEqual(["default"])
  })

  test("Pass-2 adversarial guards: restricted deny-only route refuses auto-only catalogs and forces default on mid-turn reconnect", async () => {
    const dir = scratchDir("acp-v2-70-pass2-adv-")
    const stamp = simulatedNativeIds(claudeAcpProfile.provider)
    const mkCall = (sid: string, text: string, agent: string): LanguageModelV3CallOptions => {
      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text }] }]
      return {
        prompt,
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: stamp.providerOptions(prompt, { role: { agent, system: "" } }),
      }
    }
    const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      const errorPart = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
      return { parts, errorText: errorPart === undefined ? "" : String(errorPart.error) }
    }
    const denyOnlyRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "subagent", resource: "*", effect: "deny" },
    ]
    const denyOnlyCoverage: NativeForeignCoverage = {
      channels: [
        {
          id: "hivemind-bridge",
          actions: ["subagent"],
          askMediation: "host-owned",
          denyInterception: true,
          evidence: "test host subagent bridge deny interception",
        },
      ],
    }
    const driverBase = {
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input: { readonly id: string }) => ({ kind: "decided" as const, id: input.id, effect: "allow" as const, reply: "once" as const, source: "user" as const }),
      },
      foreignCoverage: denyOnlyCoverage,
      roleScope: async (): Promise<NativeRoleScope> => ({ kind: "resolved", agent: "guarded-deny-subagent", rules: denyOnlyRules }),
    }

    // 1. Deny-only restricted route: auto-only catalog MUST refuse with zero prompts and zero mode writes.
    let autoOnlyPrompts = 0
    const autoOnlySetMode: string[] = []
    const drvAutoOnly = createNativeDelegationDriver({
      ...driverBase,
      spawnEngine: async ({ events }) => ({
        alive: true,
        newSession: async () => ({ sessionId: "fs_pass2_deny_auto_only", modes: { currentModeId: "auto", availableModes: [{ id: "auto" }] } }),
        loadSession: async () => ({ modes: { currentModeId: "auto", availableModes: [{ id: "auto" }] } }),
        prompt: async () => {
          autoOnlyPrompts += 1
          return { stopReason: "end_turn", text: "should-not-run", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (sid, mode) => {
          autoOnlySetMode.push(mode)
          events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvAutoOnly.close())
    const autoOnlyResult = await collect((await drvAutoOnly.doStream(mkCall("ses_p2_deny_auto_only", "run", "guarded-deny-subagent"))).stream)
    expect(autoOnlyResult.errorText).toContain("does not advertise default mode")
    expect(autoOnlyPrompts).toBe(0)
    expect(autoOnlySetMode).toEqual([])

    // 2. Deny-only restricted route: auto+default catalog MUST force set_mode("default") before the prompt.
    let mixedPrompts = 0
    const mixedSetMode: string[] = []
    const drvMixed = createNativeDelegationDriver({
      ...driverBase,
      spawnEngine: async ({ events }) => ({
        alive: true,
        newSession: async () => ({
          sessionId: "fs_pass2_deny_mixed",
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        prompt: async () => {
          mixedPrompts += 1
          return { stopReason: "end_turn", text: "ok-default", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (sid, mode) => {
          mixedSetMode.push(mode)
          events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvMixed.close())
    const mixedResult = await collect((await drvMixed.doStream(mkCall("ses_p2_deny_mixed", "run", "guarded-deny-subagent"))).stream)
    expect(mixedResult.errorText).toBe("")
    expect(mixedSetMode).toEqual(["default"])
    expect(mixedPrompts).toBe(1)

    // 3. Mid-turn reconnect: session/load reporting currentModeId "auto" MUST still force set_mode("default").
    let reconnectSpawns = 0
    const reconnectSetMode: string[] = []
    const reconnectPrompts: number[] = []
    const drvReconnect = createNativeDelegationDriver({
      ...driverBase,
      retryClock: { now: () => 0, wait: async () => {} },
      assessFailure: ({ error }) =>
        error instanceof AcpError && error.operation === "prompt"
          ? { delivery: { kind: "rejected", response: error, evidence: "scripted transient prompt rejection before execution" } }
          : { delivery: { kind: "unknown" } },
      spawnEngine: async ({ events }) => {
        const engineIdx = ++reconnectSpawns
        let alive = true
        const modes = { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] }
        return {
          get alive() { return alive },
          newSession: async () => ({ sessionId: "fs_pass2_deny_reconnect", modes }),
          loadSession: async () => ({ modes }),
          prompt: async () => {
            reconnectPrompts[engineIdx - 1] = (reconnectPrompts[engineIdx - 1] ?? 0) + 1
            if (engineIdx === 1) {
              alive = false
              throw new AcpError(-32099, "scripted transient prompt failure", undefined, "session/prompt", claudeAcpProfile.dialect)
            }
            return { stopReason: "end_turn", text: "ok-reconnect", thoughts: "" }
          },
          cancel: async () => {},
          setMode: async (sid, mode) => {
            reconnectSetMode.push(`${engineIdx}:${mode}`)
            events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
            return {}
          },
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    cleanups.push(() => drvReconnect.close())
    const reconnectResult = await collect((await drvReconnect.doStream(mkCall("ses_p2_deny_reconnect", "run", "guarded-deny-subagent"))).stream)
    expect(reconnectResult.errorText).toBe("")
    expect(reconnectResult.parts.some((p) => p.type === "finish")).toBe(true)
    expect(reconnectPrompts).toEqual([1, 1])
    expect(reconnectSetMode).toEqual(["1:default", "2:default"])

    // 4. Mid-turn reconnect with a load catalog advertising ONLY "auto" MUST refuse with zero prompts on engine 2.
    let reconnectAutoSpawns = 0
    const reconnectAutoSetMode: string[] = []
    const reconnectAutoPrompts: number[] = []
    const drvReconnectAuto = createNativeDelegationDriver({
      ...driverBase,
      retryClock: { now: () => 0, wait: async () => {} },
      assessFailure: ({ error }) =>
        error instanceof AcpError && error.operation === "prompt"
          ? { delivery: { kind: "rejected", response: error, evidence: "scripted transient prompt rejection before execution" } }
          : { delivery: { kind: "unknown" } },
      spawnEngine: async ({ events }) => {
        const engineIdx = ++reconnectAutoSpawns
        let alive = true
        const initialModes = { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }] }
        const autoOnlyModes = { currentModeId: "auto", availableModes: [{ id: "auto" }] }
        return {
          get alive() { return alive },
          newSession: async () => ({ sessionId: "fs_pass2_deny_reconnect_auto", modes: initialModes }),
          loadSession: async () => ({ modes: autoOnlyModes }),
          prompt: async () => {
            reconnectAutoPrompts[engineIdx - 1] = (reconnectAutoPrompts[engineIdx - 1] ?? 0) + 1
            alive = false
            throw new AcpError(-32099, "scripted transient prompt failure", undefined, "session/prompt", claudeAcpProfile.dialect)
          },
          cancel: async () => {},
          setMode: async (sid, mode) => {
            reconnectAutoSetMode.push(`${engineIdx}:${mode}`)
            events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
            return {}
          },
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    cleanups.push(() => drvReconnectAuto.close())
    const reconnectAutoResult = await collect((await drvReconnectAuto.doStream(mkCall("ses_p2_deny_reconnect_auto", "run", "guarded-deny-subagent"))).stream)
    expect(reconnectAutoResult.errorText).toContain("does not advertise default mode")
    expect(reconnectAutoPrompts[0]).toBe(1)
    expect(reconnectAutoPrompts[1] ?? 0).toBe(0)
    expect(reconnectAutoSetMode).toEqual(["1:default"])
  })
})
