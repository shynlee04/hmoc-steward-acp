import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec"
import { redactDiagnosticText, type DiagnosticRedactionOptions, type OpenCodeHostVerdict } from "../core/conflict-diagnostics.mjs"
import type { PluginIdMigrationSummary } from "../core/plugin-id-migration"
import type { HarnessProfile } from "../harness-profile"
import { HOST_MAX_MAJOR_EXCLUSIVE, HOST_MIN_VERSION } from "../host-compatibility"
import { classifyOpenCodeHostVersion, verdictOf } from "../host-detect-fold.mjs"
import { packageSpecFromArgv } from "../launch-resolution"
import type { HarnessRuntimeVariant } from "../project-options"
import { asPlainRecord, isPlainRecord } from "../protocol/plain-record"
import type { ProviderBillingMode, ProviderConfigSources } from "../protocol/provider-rpc"

export type VersionPosture = "exact" | "newer" | "older" | "missing" | "unknown"
export type DoctorAuthStatus = "signed-in" | "signed-out" | "unknown"
export type DoctorInput = { readonly harness?: string }

export type DoctorHarnessReport = {
  readonly harnessId: string
  readonly providerId: string
  readonly displayName: string
  readonly enabled: boolean
  readonly collided: boolean
  readonly binaryPath: string | null
  readonly detectedVersion: string | null
  readonly declaredVersion: string | null
  readonly versionPosture: VersionPosture
  readonly authStatus: DoctorAuthStatus
  readonly billingMode: ProviderBillingMode
  readonly activeAccountLabel: string | null
  readonly configSources: ProviderConfigSources
  readonly nextSafeCommand: string
  readonly doctorProviderNoteHeading?: string
  readonly googleAiPlanNote?: string
}

export type DoctorOpenCodePosture = {
  readonly detected: string | null
  readonly supported: boolean
  readonly range: string
  readonly status: "supported" | "unsupported" | "missing"
  readonly verdict: OpenCodeHostVerdict
}

export type DoctorDiagnosticsSummary = {
  readonly schemaVersion: number
  readonly opencode?: DoctorOpenCodePosture
  readonly trueConflicts: readonly Readonly<Record<string, unknown>>[]
  readonly recoverableStates: readonly Readonly<Record<string, unknown>>[]
  readonly issueUrl?: string
}

export type DoctorReport = {
  readonly packageVersion: string
  readonly pluginId: string
  readonly hostVersion: string
  readonly migration: PluginIdMigrationSummary
  readonly legacyDisablePosture: { readonly canonicalSelector: string; readonly legacyAlias: string; readonly active: false }
  readonly configScope: { readonly scope: "project"; readonly directory: string; readonly byHarness: Readonly<Record<string, ProviderConfigSources>> }
  readonly harnesses: readonly DoctorHarnessReport[]
  readonly diagnostics: DoctorDiagnosticsSummary
}

export type ParsedSkillDocument = { readonly name?: string; readonly description?: string; readonly body: string }
export type ParsedCommandHarnessArg =
  | { readonly ok: true; readonly harness?: string }
  | { readonly ok: false; readonly reason: "too-many-args"; readonly rawText: string }

type ParsedVersion = {
  readonly numeric: readonly number[]
  readonly prerelease: readonly string[] | null
}

const CORE_VERSION_RE = /^\d+(?:\.\d+)+$/
const COMMIT_SUFFIX_RE = /^[0-9a-f]{7,40}$/i
const PRERELEASE_ID_RE = /^[0-9A-Za-z-]+$/
const BUILD_META_RE = /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/
const DIGITS_ONLY_RE = /^\d+$/
const JSON_FENCE_OPEN = "\n## Redacted JSON\n\n```json\n"
const JSON_FENCE_CLOSE = "\n```"
const DOCTOR_INPUT_JSON_SCHEMA = {
  type: "object",
  properties: { harness: { type: "string", description: "Optional active harness ID or alias; omit to inspect all active harnesses." } },
  additionalProperties: false,
} as const
const DOCTOR_OUTPUT_JSON_SCHEMA = { type: "object", additionalProperties: true } as const

const isStrictPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isPlainRecord(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export const sanitizeMarkdownInline = (value: string, maxLen: number): string => {
  const singleLine = value.replace(/[\r\n\0\u0001-\u001f\u007f]+/g, " ").trim()
  let out = ""
  for (const ch of singleLine) {
    const mapped =
      ch === "\\"
        ? "\\\\"
        : ch === "`"
          ? "'"
          : ch === "<"
            ? "&lt;"
            : ch === ">"
              ? "&gt;"
              : ch === "["
                ? "\\["
                : ch === "]"
                  ? "\\]"
                  : ch
    if (out.length + mapped.length > maxLen) break
    out += mapped
  }
  return out
}

const neutralizeJsonCodeFences = (markdown: string): string => {
  const openIdx = markdown.indexOf(JSON_FENCE_OPEN)
  if (openIdx === -1 || !markdown.endsWith(JSON_FENCE_CLOSE)) return markdown.replaceAll("```", "'''")
  const prose = markdown.slice(0, openIdx).replaceAll("```", "'''")
  const jsonBody = markdown.slice(openIdx + JSON_FENCE_OPEN.length, -JSON_FENCE_CLOSE.length).replaceAll("```", "\\u0060\\u0060\\u0060")
  return `${prose}${JSON_FENCE_OPEN}${jsonBody}${JSON_FENCE_CLOSE}`
}

const safeErrorToken = (value: string, redactOpts: DiagnosticRedactionOptions): string =>
  redactDiagnosticText(value, redactOpts).replace(/[\r\n\0\u0001-\u001f\u007f]+/g, " ").trim().slice(0, 64)

export const parseSkillDocument = (raw: string): ParsedSkillDocument => {
  const normalized = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  const lines = normalized.split("\n")
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) return { body: normalized.trim() }
  const closeIdx = lines.findIndex((line, idx) => idx > 0 && /^---[ \t]*$/.test(line))
  if (closeIdx === -1) return { body: normalized.trim() }
  let name: string | undefined
  let description: string | undefined
  const frontmatter = lines.slice(1, closeIdx)
  for (let i = 0; i < frontmatter.length; i += 1) {
    const match = /^([a-zA-Z0-9_-]+):[ \t]*(.*)$/.exec(frontmatter[i] ?? "")
    if (match === null) continue
    const rawVal = (match[2] ?? "").trim()
    let val = ""
    if (/^[>|][+-]?$/.test(rawVal)) {
      const blockLines: string[] = []
      while (i + 1 < frontmatter.length && ((frontmatter[i + 1] ?? "") === "" || /^[ \t]+/.test(frontmatter[i + 1] ?? ""))) {
        blockLines.push((frontmatter[i + 1] ?? "").trim())
        i += 1
      }
      val = blockLines.filter((entry) => entry !== "").join(" ").trim()
    } else {
      const quoted = ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) && rawVal.length >= 2
      val = quoted ? rawVal.slice(1, -1).trim() : rawVal
    }
    if (match[1] === "name" && val !== "") name = val
    if (match[1] === "description" && val !== "") description = val
  }
  return { ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), body: lines.slice(closeIdx + 1).join("\n").trim() }
}

export const resolveHarnessFilter = (profiles: readonly HarnessProfile[], rawFilter: string): HarnessProfile | undefined => {
  const key = rawFilter.trim().toLowerCase()
  return key === "" ? undefined : profiles.find(
    (p) => p.id.toLowerCase() === key || p.provider.toLowerCase() === key || (p.configAliases ?? []).some((a) => a.toLowerCase() === key),
  )
}

export const parseDoctorInput = (
  raw: unknown, profiles: readonly HarnessProfile[], redactOpts: DiagnosticRedactionOptions,
): { readonly ok: true; readonly value: DoctorInput } | { readonly ok: false; readonly message: string } => {
  if (raw === undefined) return { ok: true, value: {} }
  if (!isStrictPlainObject(raw)) return { ok: false, message: "hmoc_steward_doctor input must be a JSON object" }
  for (const key of Object.keys(raw)) {
    if (key !== "harness") return { ok: false, message: `Unsupported argument "${safeErrorToken(key, redactOpts)}"; only optional "harness" is accepted` }
  }
  const harnessRaw = Object.hasOwn(raw, "harness") ? raw["harness"] : undefined
  if (harnessRaw === undefined) return { ok: true, value: {} }
  if (typeof harnessRaw !== "string") return { ok: false, message: 'Argument "harness" must be a string' }
  const trimmed = harnessRaw.trim()
  if (trimmed === "") return { ok: false, message: 'Argument "harness" must be a non-empty valid harness ID or omitted' }
  const matched = resolveHarnessFilter(profiles, trimmed)
  return matched === undefined
    ? { ok: false, message: `Unknown harness "${safeErrorToken(trimmed, redactOpts)}". Valid harness IDs: ${profiles.map((p) => p.id).join(", ")}` }
    : { ok: true, value: { harness: matched.id } }
}

export const createDoctorInputSchema = (
  profiles: readonly HarnessProfile[], redactOpts: DiagnosticRedactionOptions,
): StandardSchemaV1<DoctorInput, DoctorInput> & StandardJSONSchemaV1<DoctorInput, DoctorInput> => ({
  "~standard": {
    version: 1, vendor: "hmoc-steward",
    validate: (value) => { const p = parseDoctorInput(value, profiles, redactOpts); return p.ok ? { value: p.value } : { issues: [{ message: p.message }] } },
    jsonSchema: { input: () => ({ ...DOCTOR_INPUT_JSON_SCHEMA }), output: () => ({ ...DOCTOR_INPUT_JSON_SCHEMA }) },
  },
})

export const createDoctorOutputSchema = (): StandardSchemaV1<DoctorReport, Readonly<Record<string, unknown>>> &
  StandardJSONSchemaV1<DoctorReport, Readonly<Record<string, unknown>>> => ({
  "~standard": {
    version: 1, vendor: "hmoc-steward",
    validate: (value) => isPlainRecord(value) ? { value } : { issues: [{ message: "hmoc_steward_doctor output must be a JSON object" }] },
    jsonSchema: { input: () => ({ ...DOCTOR_OUTPUT_JSON_SCHEMA }), output: () => ({ ...DOCTOR_OUTPUT_JSON_SCHEMA }) },
  },
})

const parseVersion = (raw: string): ParsedVersion | undefined => {
  const trimmed = raw.trim().replace(/^v/i, "")
  if (trimmed === "") return undefined
  const plusIdx = trimmed.indexOf("+")
  let withoutBuild = trimmed
  if (plusIdx !== -1) {
    const buildMeta = trimmed.slice(plusIdx + 1)
    if (!BUILD_META_RE.test(buildMeta)) return undefined
    withoutBuild = trimmed.slice(0, plusIdx)
  }
  const dashIdx = withoutBuild.indexOf("-")
  const core = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx)
  if (!CORE_VERSION_RE.test(core)) return undefined
  const numeric = core.split(".").map((seg) => Number.parseInt(seg, 10))
  if (dashIdx === -1) return { numeric, prerelease: null }
  const suffix = withoutBuild.slice(dashIdx + 1)
  if (suffix === "") return undefined
  if (COMMIT_SUFFIX_RE.test(suffix)) return { numeric, prerelease: null }
  const preParts = suffix.split(".")
  if (preParts.some((id) => id === "" || !PRERELEASE_ID_RE.test(id))) return undefined
  return { numeric, prerelease: preParts }
}

const compareNumericParts = (a: readonly number[], b: readonly number[]): number => {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

const comparePrerelease = (a: readonly string[], b: readonly string[]): number => {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const ai = a[i]!
    const bi = b[i]!
    if (ai === bi) continue
    const aNum = DIGITS_ONLY_RE.test(ai)
    const bNum = DIGITS_ONLY_RE.test(bi)
    if (aNum && bNum) {
      const aBig = BigInt(ai)
      const bBig = BigInt(bi)
      if (aBig !== bBig) return aBig > bBig ? 1 : -1
      continue
    }
    if (aNum) return -1
    if (bNum) return 1
    return ai > bi ? 1 : -1
  }
  return a.length === b.length ? 0 : a.length > b.length ? 1 : -1
}

export const classifyVersionPosture = (binaryPath: string | null, detected: string | null, baseline: string | null): VersionPosture => {
  if (binaryPath === null) return "missing"
  if (detected === null || baseline === null) return "unknown"
  const a = parseVersion(detected)
  const b = parseVersion(baseline)
  if (a === undefined || b === undefined) return "unknown"
  if (verdictOf({ detected: detected.trim(), declared: baseline.trim(), testedBaseline: null }).verdict === "consistent") return "exact"
  const numCmp = compareNumericParts(a.numeric, b.numeric)
  if (numCmp !== 0) return numCmp > 0 ? "newer" : "older"
  if (a.prerelease !== null && b.prerelease !== null) {
    const preCmp = comparePrerelease(a.prerelease, b.prerelease)
    if (preCmp !== 0) return preCmp > 0 ? "newer" : "older"
  } else if (a.prerelease !== null) {
    return "older"
  } else if (b.prerelease !== null) {
    return "newer"
  }
  return detected.trim().replace(/^v/i, "") === baseline.trim().replace(/^v/i, "") ? "exact" : "unknown"
}

const HOST_BOUNDS = Object.freeze({ minVersion: HOST_MIN_VERSION, maxMajorExclusive: HOST_MAX_MAJOR_EXCLUSIVE })

export const classifyHostOpenCodePosture = (hostVersion: string): DoctorOpenCodePosture => {
  const trimmed = hostVersion.trim()
  if (trimmed === "" || trimmed.toLowerCase() === "unknown") {
    return {
      detected: null,
      supported: false,
      status: "missing",
      verdict: "unverified",
      range: classifyOpenCodeHostVersion("", HOST_BOUNDS).range,
    }
  }
  const classified = /[\r\n]/.test(trimmed)
    ? classifyOpenCodeHostVersion("", HOST_BOUNDS)
    : classifyOpenCodeHostVersion(trimmed, HOST_BOUNDS)
  return {
    detected: classified.detected,
    supported: classified.supported,
    status: classified.status,
    verdict: classified.verdict,
    range: classified.range,
  }
}

export const nextSafeCommandFor = (input: {
  readonly profile: HarnessProfile
  readonly binaryPath: string | null
  readonly authStatus: DoctorAuthStatus
  readonly collided: boolean
  readonly enabled: boolean
  readonly runtimeVariant: HarnessRuntimeVariant | undefined
  readonly platform: string
  readonly arch?: string
  readonly versionPosture?: VersionPosture
  readonly declaredVersion?: string | null
}): string => {
  if (input.collided) return "Disable the conflicting provider plugin in opencode.json or run node bin/hmoc-steward-acp.mjs --diagnostics from your hmoc-steward-acp checkout"
  if (!input.enabled) return "/acp-harnesses"
  const signInCmd = input.profile.accountIsolation?.signInLabel ?? input.profile.copy.signIn
  if (input.binaryPath === null) {
    const managedAbsentOnPlatform =
      input.profile.launch.managedInstallFor !== undefined &&
      input.profile.launch.managedInstallFor({}, input.profile.launch.managedInstall, {
        platform: input.platform,
        arch: input.arch ?? "x64",
      }) === undefined
    if (managedAbsentOnPlatform) {
      const cmd = input.profile.launch.defaultCommand
      const acpEntry = cmd !== undefined ? input.profile.launch.argv(cmd, undefined, input.platform).join(" ") : input.profile.id
      return `${input.profile.copy.install} / harnesses.${input.profile.id}.bin (no ${input.platform} managed fallback; install ${acpEntry}); then run ${signInCmd}`
    }
    if (input.profile.launch.variantCommand !== undefined && input.profile.launch.variantArgv !== undefined) {
      const variantPkg = packageSpecFromArgv(input.profile.launch.variantArgv("npx", input.runtimeVariant))
      const installStep =
        variantPkg !== undefined
          ? `install ${variantPkg} or set ${input.profile.launch.envOverride} / harnesses.${input.profile.id}.bin`
          : `${input.profile.copy.install} / harnesses.${input.profile.id}.bin`
      return `${installStep}; then run ${signInCmd}`
    }
    return `${input.profile.copy.install}; then run ${signInCmd}`
  }
  if (input.versionPosture === "older") {
    const commandBin = input.profile.launch.variantCommand?.(input.runtimeVariant) ?? input.profile.launch.defaultCommand ?? input.profile.id
    const targetVersion = input.declaredVersion ? ` (>= ${input.declaredVersion})` : ""
    const upgradeStep = `update older ${commandBin} CLI${targetVersion} (${input.profile.copy.install})`
    return input.authStatus !== "signed-in" ? `${upgradeStep}; then run ${signInCmd}` : upgradeStep
  }
  if (input.authStatus !== "signed-in") return signInCmd
  const commandBin = input.profile.launch.variantCommand?.(input.runtimeVariant) ?? input.profile.launch.defaultCommand
  if (commandBin === undefined) return "/acp-harnesses"
  const argv = input.profile.launch.variantArgv !== undefined
    ? input.profile.launch.variantArgv(commandBin, input.runtimeVariant, undefined, input.platform)
    : input.profile.launch.argv(commandBin, undefined, input.platform)
  return argv.join(" ")
}

const parseRecordArray = (raw: unknown): readonly Readonly<Record<string, unknown>>[] =>
  Array.isArray(raw) ? raw.flatMap((item) => { const rec = asPlainRecord(item); return rec === undefined ? [] : [rec] }) : []

const decodeOpenCodePosture = (raw: unknown): DoctorOpenCodePosture | undefined => {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const status = rec["status"]
  const verdict = rec["verdict"]
  const detected = rec["detected"]
  const supported = rec["supported"]
  const range = rec["range"]
  if (
    (status !== "supported" && status !== "unsupported" && status !== "missing") ||
    (verdict !== "consistent" && verdict !== "newer" && verdict !== "mismatch" && verdict !== "unverified") ||
    (detected !== null && typeof detected !== "string") ||
    typeof supported !== "boolean" ||
    typeof range !== "string"
  ) {
    return undefined
  }
  return { detected, supported, range, status, verdict }
}

export const decodeDiagnosticsSummary = (jsonText: string): DoctorDiagnosticsSummary => {
  let parsed: unknown
  try { parsed = JSON.parse(jsonText) } catch { return { schemaVersion: 1, trueConflicts: [], recoverableStates: [] } }
  const rec = asPlainRecord(parsed)
  const trueConflicts = parseRecordArray(rec?.["trueConflicts"])
  const issueUrl = typeof rec?.["issueUrl"] === "string" && trueConflicts.length > 0 ? rec["issueUrl"] : undefined
  const opencode = decodeOpenCodePosture(rec?.["opencode"])
  return {
    schemaVersion: typeof rec?.["schemaVersion"] === "number" ? rec["schemaVersion"] : 1,
    ...(opencode === undefined ? {} : { opencode }),
    trueConflicts,
    recoverableStates: parseRecordArray(rec?.["recoverableStates"]),
    ...(issueUrl === undefined ? {} : { issueUrl }),
  }
}

export const parseCommandHarnessArg = (prompt: unknown): ParsedCommandHarnessArg => {
  const text = isPlainRecord(prompt) && typeof prompt["text"] === "string" ? prompt["text"].trim() : ""
  if (text === "") return { ok: true }
  const stripped = text.replace(/^\/acp-doctor(?=\s|$)/i, "").trim()
  if (stripped === "") return { ok: true }
  const tokens = stripped.split(/\s+/)
  return tokens.length > 1 ? { ok: false, reason: "too-many-args", rawText: stripped } : { ok: true, harness: tokens[0] }
}

export const formatDoctorSummaryLine = (report: DoctorReport, redactOpts: DiagnosticRedactionOptions): string => {
  const total = report.harnesses.length
  let ready = 0
  let degraded = 0
  let unavailable = 0
  for (const h of report.harnesses) {
    if (h.collided || !h.enabled || h.binaryPath === null) unavailable += 1
    else if (h.authStatus === "signed-in" && h.versionPosture !== "older") ready += 1
    else degraded += 1
  }
  const conflicts = report.diagnostics.trueConflicts.length
  const raw = `ACP Doctor: ${total} ${total === 1 ? "harness" : "harnesses"} (${ready} ready, ${degraded} degraded, ${unavailable} unavailable; ${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}) — node bin/hmoc-steward-acp.mjs --diagnostics (from checkout)`
  return sanitizeMarkdownInline(redactDiagnosticText(raw, redactOpts), 160)
}

export const formatDoctorMarkdown = (
  report: DoctorReport, diagnosticsMarkdown: string, redactOpts: DiagnosticRedactionOptions,
): string => {
  const safe = (value: string, maxLen: number): string => sanitizeMarkdownInline(redactDiagnosticText(value, redactOpts), maxLen)
  const lines = [
    `# ${safe(report.pluginId, 64)} ACP Doctor`, "",
    `- **Package:** ${safe(report.pluginId, 64)}@${safe(report.packageVersion, 32)} (host: ${safe(report.hostVersion, 64)})`,
    `- **Migration:** status=${report.migration.status}, copied=${report.migration.copiedCount}, skipped=${report.migration.skippedExistingCount}, failed=${report.migration.failedCount}, ignored=${report.migration.ignoredCount}, kv=${report.migration.kvCutover}`,
    `- **Disable selectors:** \`${safe(report.legacyDisablePosture.canonicalSelector, 64)}\` (legacy alias \`${safe(report.legacyDisablePosture.legacyAlias, 64)}\`, active=${String(report.legacyDisablePosture.active)})`,
    `- **Config scope:** ${report.configScope.scope} (${safe(report.configScope.directory, 200)})`, "", "## Harness Status", "",
  ]
  for (const h of report.harnesses) {
    const src = `enabled=${h.configSources.enabled}, bin=${h.configSources.binaryPath}, bridge=${h.configSources.bridgeMode}, variant=${h.configSources.runtimeVariant}`
    const binaryLabel = h.binaryPath === null ? (h.collided ? "unchecked" : "missing") : safe(h.binaryPath, 200)
    lines.push(
      `- **${safe(h.displayName, 80)}** (\`${safe(h.harnessId, 64)}\` -> \`${safe(h.providerId, 64)}\`): enabled=${String(h.enabled)}, binary=${binaryLabel}, version=${h.detectedVersion === null ? "unmeasured" : safe(h.detectedVersion, 64)} (${h.versionPosture}), auth=${h.authStatus}, billing=${h.billingMode}, account=${h.activeAccountLabel === null ? "none" : safe(h.activeAccountLabel, 120)}, collided=${String(h.collided)}`,
      `  - Config sources: ${src}`,
      `  - Next safe command: \`${safe(h.nextSafeCommand, 200)}\``,
    )
    if (h.googleAiPlanNote !== undefined) {
      const heading = safe(h.doctorProviderNoteHeading ?? "Provider note", 80)
      lines.push(`  - ${heading}: ${h.googleAiPlanNote}`)
    }
  }
  lines.push("", neutralizeJsonCodeFences(redactDiagnosticText(diagnosticsMarkdown, redactOpts)))
  return redactDiagnosticText(lines.join("\n"), redactOpts)
}
