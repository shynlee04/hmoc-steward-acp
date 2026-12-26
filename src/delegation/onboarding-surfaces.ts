import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import {
  formatDiagnosticsCliOutput, isUnsupportedOptionalHookError, redactDiagnosticText, redactDiagnosticValue,
  type DiagnosticFaultInput, type DiagnosticRedactionOptions, type DiagnosticsHarnessEntry, type DiagnosticsReportInput,
} from "../core/conflict-diagnostics.mjs"
import type { PluginIdMigrationStatus, PluginIdMigrationSummary } from "../core/plugin-id-migration"
import { isWslEnvironment, resolveHome, type CrossOsEnv } from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile"
import { HARNESS_DIAGNOSTIC_LABELS } from "../harness-descriptors.mjs"
import { harnessUiDescriptor } from "../harness-ui-descriptors"
import { HOST_VERSION_RANGE } from "../host-compatibility"
import { declaredAcpVersionFor, TESTED_BASELINES, verdictOf } from "../host-detect-fold.mjs"
import type { AcpBinaryProvenance } from "../launch-resolution"
import { boundedJournalMessage, readAuthState, resolveActiveAuthAccountId } from "../opencode/harness-auth-state"
import type { ProviderSettingsStore } from "../opencode/provider-settings-store"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../package-version"
import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "../process-ownership"
import { isPlainRecord } from "../protocol/plain-record"
import type { ProviderConfigSources, ProviderScope } from "../protocol/provider-rpc"
import {
  classifyHostOpenCodePosture, classifyVersionPosture, createDoctorInputSchema, createDoctorOutputSchema,
  decodeDiagnosticsSummary, formatDoctorMarkdown, formatDoctorSummaryLine,
  nextSafeCommandFor, parseCommandHarnessArg, parseDoctorInput, parseSkillDocument,
  resolveHarnessFilter, sanitizeMarkdownInline,
  type DoctorAuthStatus, type DoctorHarnessReport, type DoctorReport,
} from "./doctor-report"
import { hasLiveCatalogAuth } from "./provider-rpc"
import { resolveProviderBillingMode } from "./provider-rpc-summary"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type Disposable = { dispose(): Promise<void> }

type SkillRegistrationPayload = {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly autoinvoke: false
  readonly path: string
  readonly content: string
}

const ONBOARDING_SKILL_ID = "hmoc-steward-acp-onboarding"
const DOCTOR_TOOL_NAME = "hmoc_steward_doctor"
const DOCTOR_COMMAND_NAME = "acp-doctor"
const DEFAULT_SKILL_DESCRIPTION =
  "Install, verify, configure, and troubleshoot hmoc-steward-acp in OpenCode V2 across active ACP harnesses."
const SKILL_DOCUMENT_PATH = fileURLToPath(new URL("../../skills/hmoc-steward-acp-onboarding/SKILL.md", import.meta.url))

export interface OnboardingSurfaceDeps {
  readonly hostVersion: string
  readonly cwd: string
  readonly activeScope: Extract<ProviderScope, { readonly kind: "project" }>
  readonly osEnv: CrossOsEnv
  readonly profiles: readonly HarnessProfile[]
  readonly settingsStore: ProviderSettingsStore
  readonly storage: { readonly get: (key: string) => Promise<unknown> }
  readonly acpBinary: Readonly<Record<string, AcpBinaryProvenance>>
  readonly collidedOwners: ReadonlyMap<string, string>
  readonly migrationSummary: PluginIdMigrationSummary
  readonly resolveDefaultEnabled?: (profile: HarnessProfile, scope: ProviderScope) => boolean
  readonly resolveAuthEpoch?: (harnessId: string) => number
  readonly skillDocumentPath?: string
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
}

const isMigrationStatus = (v: unknown): v is PluginIdMigrationStatus =>
  v === "migrated" || v === "already-migrated" || v === "not-needed" || v === "partial-retry" || v === "partial-failure"

export const createMigrationSummaryTracker = (bridgeJournal?: (entry: Record<string, unknown>) => void) => {
  let current: PluginIdMigrationSummary = {
    status: "not-needed", fromPluginId: LEGACY_PLUGIN_ID, toPluginId: PLUGIN_ID,
    copiedCount: 0, skippedExistingCount: 0, failedCount: 0, ignoredCount: 0,
    kvCutover: "one-time-namespace-cutover", migratedAt: null,
  }
  const recordFailure = (): void => { current = { ...current, status: "partial-failure", failedCount: current.failedCount + 1 } }
  return {
    journal: (entry: Record<string, unknown>): void => {
      bridgeJournal?.(entry)
      if (entry["event"] === "plugin-id-migration-refused") { recordFailure(); return }
      if (entry["event"] !== "plugin-id-migration") return
      const { status, copiedCount, skippedExistingCount, failedCount, ignoredCount, fromPluginId, toPluginId, migratedAt } = entry
      if (!isMigrationStatus(status) || typeof copiedCount !== "number" || typeof skippedExistingCount !== "number" || typeof failedCount !== "number" || typeof ignoredCount !== "number") return
      current = {
        status,
        fromPluginId: typeof fromPluginId === "string" ? fromPluginId : LEGACY_PLUGIN_ID,
        toPluginId: typeof toPluginId === "string" ? toPluginId : PLUGIN_ID,
        copiedCount,
        skippedExistingCount,
        failedCount,
        ignoredCount,
        kvCutover: "one-time-namespace-cutover",
        migratedAt: typeof migratedAt === "string" ? migratedAt : null,
      }
    },
    recordFailure,
    summary: (): PluginIdMigrationSummary => current,
  }
}

const toDisposable = (value: unknown): Disposable => {
  const disposeFn = isPlainRecord(value) ? Reflect.get(value, "dispose") : undefined
  return typeof disposeFn !== "function"
    ? { dispose: async () => {} }
    : { dispose: async () => { await Promise.resolve(Reflect.apply(disposeFn, value, [])) } }
}

const redactedErrorMessage = (error: unknown, redactOpts: DiagnosticRedactionOptions): string =>
  boundedJournalMessage(
    redactDiagnosticText(error instanceof Error ? error.message : String(error), redactOpts)
      .replace(/[\r\n\0\u0001-\u001f\u007f-\u009f]+/g, " ")
      .trim(),
  ).trim()

const runOptionalTransform = async (
  hookName: string,
  register: () => Promise<Disposable> | undefined,
  redactOpts: DiagnosticRedactionOptions,
  bridgeJournal?: (entry: Record<string, unknown>) => void,
): Promise<Disposable | undefined> => {
  try {
    return await register()
  } catch (error) {
    if (!isUnsupportedOptionalHookError(error)) throw error
    bridgeJournal?.({ event: "optional-hook-absent", hook: hookName, message: redactedErrorMessage(error, redactOpts) })
    return undefined
  }
}

// Skill.Info fields use Effect Brand phantom types that cannot be constructed
// without importing `effect` or casting (both banned by CS-SEAM-04/CS-TYPE-01);
// keep the registration payload strictly typed via SkillRegistrationPayload.
const registerOptionalSkillTransform = async (
  ctx: PluginContext,
  payload: SkillRegistrationPayload,
  redactOpts: DiagnosticRedactionOptions,
  bridgeJournal?: (entry: Record<string, unknown>) => void,
): Promise<Disposable | undefined> => {
  const domain: unknown = Reflect.get(ctx, "skill")
  const transformFn = isPlainRecord(domain) ? Reflect.get(domain, "transform") : undefined
  if (typeof transformFn !== "function") return undefined
  return runOptionalTransform(
    "skill.transform",
    async () => {
      const reg: unknown = await Promise.resolve(Reflect.apply(transformFn, domain, [(editor: unknown) => {
        const addFn = isPlainRecord(editor) ? Reflect.get(editor, "add") : undefined
        if (typeof addFn === "function") Reflect.apply(addFn, editor, [payload])
      }]))
      return toDisposable(reg)
    },
    redactOpts,
    bridgeJournal,
  )
}

const emitDoctorSynthetic = async (
  ctx: PluginContext,
  sessionID: string,
  text: string,
  description: string,
  redactOpts: DiagnosticRedactionOptions,
  bridgeJournal?: (entry: Record<string, unknown>) => void,
): Promise<void> => {
  if (typeof ctx.session?.synthetic !== "function") {
    bridgeJournal?.({ event: "acp-doctor-synthetic-unavailable" })
    return
  }
  await ctx.session.synthetic({
    sessionID,
    text: redactDiagnosticText(text, redactOpts),
    description: sanitizeMarkdownInline(redactDiagnosticText(description, redactOpts), 160),
    metadata: { source: "native-delegation", kind: "acp-doctor-report" },
    resume: false,
  })
}

const sanitizeDiagnosticsInputForMarkdown = (
  input: DiagnosticsReportInput,
  redactOpts: DiagnosticRedactionOptions,
): DiagnosticsReportInput => {
  const safe = (value: string, maxLen: number): string =>
    sanitizeMarkdownInline(redactDiagnosticText(value, redactOpts), maxLen)
  return {
    ...input,
    opencode: {
      ...input.opencode,
      resolved: input.opencode.resolved === null ? null : safe(input.opencode.resolved, 200),
      detected: input.opencode.detected === null ? null : safe(input.opencode.detected, 64),
    },
    harnesses: input.harnesses.map((h) => ({
      ...h,
      path: h.path === null ? null : safe(h.path, 200),
      detected: h.detected === null ? null : safe(h.detected, 64),
    })),
    ...(input.conflicts === undefined
      ? {}
      : {
          conflicts: input.conflicts.map((c) => ({
            ...c,
            ...(c.owner === undefined ? {} : { owner: safe(c.owner, 120) }),
            ...(c.detail === undefined ? {} : { detail: safe(c.detail, 240) }),
            ...(c.provider === undefined ? {} : { provider: safe(c.provider, 64) }),
            ...(c.contract === undefined ? {} : { contract: safe(c.contract, 80) }),
            ...(c.opencodeVersion === undefined ? {} : { opencodeVersion: safe(c.opencodeVersion, 64) }),
            ...(c.harnessVersion === undefined ? {} : { harnessVersion: safe(c.harnessVersion, 64) }),
            ...(c.title === undefined ? {} : { title: safe(c.title, 120) }),
          })),
        }),
  }
}

export const registerOnboardingSurfaces = async (ctx: PluginContext, deps: OnboardingSurfaceDeps): Promise<readonly Disposable[]> => {
  const redactOpts: DiagnosticRedactionOptions = { homeDir: resolveHome(deps.osEnv), env: deps.osEnv.env, platform: deps.osEnv.platform }
  const skillPath = deps.skillDocumentPath ?? SKILL_DOCUMENT_PATH
  const disposables: Disposable[] = []

  const buildDoctorReport = async (harnessFilter?: string): Promise<{ readonly report: DoctorReport; readonly diagnosticsMarkdown: string }> => {
    const selected = harnessFilter === undefined ? deps.profiles : deps.profiles.filter((p) => p.id === harnessFilter)
    const byHarness: Record<string, ProviderConfigSources> = {}
    const harnessReports: DoctorHarnessReport[] = []
    const diagHarnesses: DiagnosticsHarnessEntry[] = []
    const conflicts: DiagnosticFaultInput[] = []

    for (const profile of selected) {
      const detail = await deps.settingsStore.getEffectiveOverrideDetail(deps.activeScope, profile.id)
      byHarness[profile.id] = detail.sources
      const provenance = Object.hasOwn(deps.acpBinary, profile.id) ? deps.acpBinary[profile.id] : undefined
      const rawPath = provenance?.packageRunnerFallback === true ? null : (provenance?.path ?? null)
      const detectedVersion = rawPath === null ? null : (provenance?.version ?? null)
      const authDoc = await readAuthState(deps.storage, profile.id).catch(() => undefined)
      const catalogAuthenticated =
        authDoc === undefined && rawPath !== null
          ? await hasLiveCatalogAuth({
              storage: deps.storage,
              osEnv: deps.osEnv,
              harnessId: profile.id,
              acpBinary: provenance,
              authEpoch: deps.resolveAuthEpoch?.(profile.id) ?? 0,
              accountId: "default",
            })
          : false
      const activeAccountId =
        resolveActiveAuthAccountId(authDoc) ??
        authDoc?.activeAccountId ??
        (authDoc?.accounts?.length === 1 ? authDoc.accounts[0]?.accountId : undefined)
      const activeAccount =
        activeAccountId === undefined
          ? undefined
          : (authDoc?.accounts ?? []).find((e) => e.accountId === activeAccountId)
      const activeAccountBroken =
        activeAccount !== undefined &&
        (activeAccount.authStatus === "pending-login" || activeAccount.authStatus === "auth-failed")
      const authStatus: DoctorAuthStatus =
        (authDoc?.state === "signed-in" && !activeAccountBroken) || catalogAuthenticated
          ? "signed-in"
          : authDoc?.state === "signed-out" || activeAccountBroken
            ? "signed-out"
            : "unknown"
      const activeAccountLabel =
        activeAccount === undefined
          ? null
          : redactDiagnosticText(
              activeAccount.authStatus === "pending-login" || activeAccount.authStatus === "auth-failed"
                ? `${activeAccount.label} (${activeAccount.authStatus})`
                : authDoc?.state === "signed-out"
                  ? `${activeAccount.label} (signed-out)`
                  : activeAccount.label,
              redactOpts,
            )
      const envViews = await deps.settingsStore.listEnvViews(deps.activeScope, profile.id).catch(() => [])
      const billingMode = await resolveProviderBillingMode({
        profile,
        authDoc,
        catalogAuthenticated,
        settingsStore: deps.settingsStore,
        envViews,
        platform: deps.osEnv.platform,
      })
      const isManagedProfile = profile.launch.managedInstall !== undefined || profile.launch.managedInstallFor !== undefined
      const isManagedSelection = rawPath !== null && provenance?.source === "managed"
      const declaredVersion = isManagedProfile && !isManagedSelection
        ? null
        : declaredAcpVersionFor(profile.id, deps.osEnv.platform, deps.osEnv.arch, rawPath ?? undefined)
      const baselineCandidate = Object.hasOwn(TESTED_BASELINES, profile.id)
        ? (TESTED_BASELINES[profile.id] ?? null)
        : null
      const testedBaseline = declaredVersion !== null && (!isManagedProfile || (isManagedSelection && baselineCandidate === declaredVersion))
        ? baselineCandidate
        : null
      const collidedOwner = deps.collidedOwners.get(profile.id)
      const collided = collidedOwner !== undefined
      const enabled =
        !collided &&
        (detail.override.enabled ?? (deps.resolveDefaultEnabled?.(profile, deps.activeScope) ?? true))
      if (collided) conflicts.push({ kind: "provider-collision", harness: profile.id, provider: profile.provider, owner: collidedOwner })
      if (authStatus === "signed-out") conflicts.push({ kind: "signed-out", harness: profile.id })
      const uiDescriptor = harnessUiDescriptor(profile.id)
      const versionPosture =
        collided && rawPath === null
          ? "unknown"
          : classifyVersionPosture(rawPath, detectedVersion, declaredVersion ?? testedBaseline)
      harnessReports.push({
        harnessId: profile.id, providerId: profile.provider,
        displayName: profile.copy.providerName.trim() || profile.dialect.displayName,
        enabled, collided,
        binaryPath: rawPath === null ? null : redactDiagnosticText(rawPath, redactOpts),
        detectedVersion, declaredVersion,
        versionPosture,
        authStatus,
        billingMode,
        activeAccountLabel,
        configSources: detail.sources,
        nextSafeCommand: nextSafeCommandFor({
          profile,
          binaryPath: rawPath,
          authStatus,
          collided,
          enabled,
          platform: deps.osEnv.platform,
          arch: deps.osEnv.arch,
          versionPosture,
          declaredVersion: declaredVersion ?? testedBaseline,
        }),
        ...(uiDescriptor.doctorProviderNote === undefined ? {} : { googleAiPlanNote: uiDescriptor.doctorProviderNote }),
        ...(uiDescriptor.doctorProviderNoteHeading === undefined ? {} : { doctorProviderNoteHeading: uiDescriptor.doctorProviderNoteHeading }),
      })
      if (!collided) {
        diagHarnesses.push({
          id: profile.id, path: rawPath, detected: detectedVersion,
          detectedDetail: rawPath === null ? "unresolved-binary" : detectedVersion === null ? "no-documented-version-surface" : "probed",
          declared: declaredVersion, testedBaseline,
          ...verdictOf({ detected: detectedVersion, declared: declaredVersion, testedBaseline }),
        })
      }
    }

    const opencodePosture = classifyHostOpenCodePosture(deps.hostVersion)
    const diagnosticsInput: DiagnosticsReportInput = {
      package: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
      host: {
        platform: deps.osEnv.platform, arch: deps.osEnv.arch, target: `${deps.osEnv.platform}-${deps.osEnv.arch}`,
        isWsl: isWslEnvironment(deps.osEnv), nodeVersion: process.versions.node ?? process.version, bunVersion: process.versions.bun ?? null,
      },
      opencode: {
        resolved: null, detected: opencodePosture.detected, supported: opencodePosture.supported,
        range: HOST_VERSION_RANGE, status: opencodePosture.status, verdict: opencodePosture.verdict,
        desktop: { status: "unknown", reason: "in-process-server-doctor", apps: [] },
      },
      harnesses: diagHarnesses,
      ...(conflicts.length === 0 ? {} : { conflicts }),
    }
    const diagnosticsJson = formatDiagnosticsCliOutput(diagnosticsInput, { ...redactOpts, harnessLabels: HARNESS_DIAGNOSTIC_LABELS, json: true })
    const diagnosticsMarkdown = formatDiagnosticsCliOutput(sanitizeDiagnosticsInputForMarkdown(diagnosticsInput, redactOpts), { ...redactOpts, harnessLabels: HARNESS_DIAGNOSTIC_LABELS, json: false })
    const hostVersion = opencodePosture.detected ?? (opencodePosture.status === "missing" ? "unknown" : "unparsed")
    const report: DoctorReport = redactDiagnosticValue({
      packageVersion: PACKAGE_VERSION, pluginId: PLUGIN_ID, hostVersion, migration: deps.migrationSummary,
      legacyDisablePosture: { canonicalSelector: `-${PLUGIN_ID}`, legacyAlias: `-${LEGACY_PLUGIN_ID}`, active: false },
      configScope: { scope: "project", directory: redactDiagnosticText(deps.cwd, redactOpts), byHarness },
      harnesses: harnessReports,
      diagnostics: decodeDiagnosticsSummary(diagnosticsJson),
    }, redactOpts)
    return { report, diagnosticsMarkdown }
  }

  try {
    const skillDomain: unknown = Reflect.get(ctx, "skill")
    if (isPlainRecord(skillDomain) && typeof Reflect.get(skillDomain, "transform") === "function") {
      const rawSkill = await readFile(skillPath, "utf8").catch((error: unknown) => {
        deps.bridgeJournal?.({ event: "onboarding-skill-unavailable", path: redactDiagnosticText(skillPath, redactOpts), message: redactedErrorMessage(error, redactOpts) })
        return undefined
      })
      if (rawSkill !== undefined) {
        const parsed = parseSkillDocument(rawSkill)
        const skillReg = await registerOptionalSkillTransform(ctx, {
          id: ONBOARDING_SKILL_ID, name: parsed.name ?? ONBOARDING_SKILL_ID,
          description: parsed.description ?? DEFAULT_SKILL_DESCRIPTION, autoinvoke: false, path: skillPath, content: parsed.body,
        }, redactOpts, deps.bridgeJournal)
        if (skillReg !== undefined) disposables.push(skillReg)
      }
    }

    if (typeof ctx.tool?.transform === "function") {
      const toolReg = await runOptionalTransform(
        "tool.transform",
        () => ctx.tool.transform((editor) => {
          editor.add({
            name: DOCTOR_TOOL_NAME,
            description:
              "Strictly read-only, zero-mutation ACP diagnostics for Hivemind Steward: inspects versions, migration/disable posture, config precedence, per-harness binary/auth/account status, provider notes, and compatibility conflict verdicts without writes, login spawns, or prompts.",
            input: createDoctorInputSchema(deps.profiles, redactOpts),
            output: createDoctorOutputSchema(),
            options: { codemode: false },
            execute: async (rawInput) => {
              const parsed = parseDoctorInput(rawInput, deps.profiles, redactOpts)
              if (!parsed.ok) throw new Error(parsed.message)
              let report: DoctorReport
              try {
                ({ report } = await buildDoctorReport(parsed.value.harness))
              } catch (error) {
                throw new Error(redactedErrorMessage(error, redactOpts))
              }
              return {
                output: report,
                content: JSON.stringify(report, null, 2),
                metadata: { pluginId: PLUGIN_ID, packageVersion: PACKAGE_VERSION, harnessCount: report.harnesses.length, trueConflictCount: report.diagnostics.trueConflicts.length },
              }
            },
          })
        }),
        redactOpts,
        deps.bridgeJournal,
      )
      if (toolReg !== undefined) disposables.push(toolReg)
    }

    if (typeof ctx.command?.transform === "function") {
      const commandReg = await runOptionalTransform(
        "command.transform",
        () => ctx.command.transform((editor) => {
          editor.add({
            name: DOCTOR_COMMAND_NAME,
            description: "Inspect read-only ACP harness readiness, config provenance, and compatibility diagnostics",
            execute: async (input): Promise<void> => {
              const sessionID = typeof input?.sessionID === "string" && input.sessionID.trim() !== "" ? input.sessionID : undefined
              if (sessionID === undefined) return
              const parsedArg = parseCommandHarnessArg(input.prompt)
              if (!parsedArg.ok) {
                const safeRaw = sanitizeMarkdownInline(redactDiagnosticText(parsedArg.rawText, redactOpts), 64)
                await emitDoctorSynthetic(
                  ctx,
                  sessionID,
                  `# ${PLUGIN_ID} ACP Doctor\n\nUsage: \`/acp-doctor [harness]\`. Expected at most one harness ID; received "${safeRaw}". Valid harnesses: ${deps.profiles.map((p) => p.id).join(", ")}.`,
                  "ACP Doctor: invalid arguments — use /acp-doctor [harness]",
                  redactOpts,
                  deps.bridgeJournal,
                )
                return
              }
              const arg = parsedArg.harness
              const matched = arg === undefined ? undefined : resolveHarnessFilter(deps.profiles, arg)
              if (arg !== undefined && matched === undefined) {
                const safeArg = sanitizeMarkdownInline(redactDiagnosticText(arg, redactOpts), 64)
                const boundedRawArg = redactDiagnosticText(arg, redactOpts).replace(/[\r\n\0\u0001-\u001f\u007f]+/g, " ").trim().slice(0, 64)
                await emitDoctorSynthetic(
                  ctx,
                  sessionID,
                  `# ${PLUGIN_ID} ACP Doctor\n\nUnknown harness "${safeArg}". Valid harnesses: ${deps.profiles.map((p) => p.id).join(", ")}.`,
                  `ACP Doctor: unknown harness "${boundedRawArg}" — use /acp-doctor [harness]`,
                  redactOpts,
                  deps.bridgeJournal,
                )
                return
              }
              let built: { readonly report: DoctorReport; readonly diagnosticsMarkdown: string }
              try {
                built = await buildDoctorReport(matched?.id)
              } catch (error) {
                throw new Error(redactedErrorMessage(error, redactOpts))
              }
              await emitDoctorSynthetic(
                ctx,
                sessionID,
                formatDoctorMarkdown(built.report, built.diagnosticsMarkdown, redactOpts),
                formatDoctorSummaryLine(built.report, redactOpts),
                redactOpts,
                deps.bridgeJournal,
              )
            },
          })
        }),
        redactOpts,
        deps.bridgeJournal,
      )
      if (commandReg !== undefined) disposables.push(commandReg)
    }

    return disposables
  } catch (error) {
    for (const reg of disposables.splice(0).reverse()) {
      await reg.dispose().catch(() => {})
    }
    throw error
  }
}
