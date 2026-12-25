import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readArtifactIdentity, realPathOf, resolveCrossOsEnv } from "../src/cross-os-platform"
import { createAccountLaunchCache } from "../src/delegation/account-launch-cache"
import {
  prepareProfileEngine,
  spawnProfileEngine,
  type EngineFsTakeoverEvidence,
  type EngineLaunchView,
} from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityDialect, devinDialect, type WireDialect } from "../src/wire-dialect"
import { FAKE_BIN } from "./support/engine"
import { antigravityProfile } from "../src/harness-antigravity"
import { REGISTERED_PROFILES } from "../src/harness-profile"
import { resolveLaunch } from "../src/launch-resolution"
import { readCapturedEnv, restoreSavedEnv, setEnv, SPAWN_ENV_FIXTURE } from "./support/spawn-env"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import type { BundleQualificationVerifier, RouteQualificationContext } from "../src/core/qualification-receipt"
import { testToken } from "./support/test-tokens"

// REQ-HSF-01: the leaf's public surface is the narrowed EngineLaunchView —
// a plain literal carrying id/launch/dialect/copy.install, never a
// HarnessProfile — and it yields a working engine over the scripted fake.

const dirs: string[] = []
const engines: HarnessEngine[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  restoreSavedEnv()
})

describe("engine-launch leaf", () => {
  test("leaf-minimal-view-engine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-"))
    dirs.push(dir)
    setEnv("FAKE_ACP_LOG", join(dir, "wire.ndjson"))
    const view: EngineLaunchView = {
      id: "devin",
      launch: {
        envOverride: "DEVIN_BIN",
        precedence: "configured-first",
        defaultCommand: "devin",
        homeFallback: [{ base: "home", relPath: ".local/bin/devin" }],
        argv: (bin) => [bin, "acp"],
      },
      dialect: devinDialect,
      copy: { install: "install the Devin CLI or set DEVIN_BIN" },
    }
    const engine = await spawnProfileEngine(view, FAKE_BIN)({ cwd: process.cwd(), events: {} })
    engines.push(engine)
    const session = await engine.newSession(process.cwd())
    expect(session.sessionId).toContain("fake-session")
    expect(session.configOptions?.map((o) => o.id)).toEqual(["mode", "model", "thought_level"])
  })

  test("MH-25: launch diagnostics never echo secret values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-mh25-diag-"))
    dirs.push(dir)
    setEnv("OPENAI_API_KEY", "mh25-openai-sentinel-value")
    const view: EngineLaunchView = {
      id: "devin",
      launch: {
        envOverride: "DEVIN_BIN",
        precedence: "configured-first",
        defaultCommand: "devin",
        homeFallback: [{ base: "home", relPath: ".local/bin/devin" }],
        argv: (bin) => [bin, "acp"],
      },
      dialect: devinDialect,
      copy: { install: "install the Devin CLI or set DEVIN_BIN" },
    }
    const error = await spawnProfileEngine(view, "definitely-missing-mh25-bin")({ cwd: dir, events: {} }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain("mh25-openai-sentinel-value")
  })

  test("MH-20: spawnProfileEngine ignores any residual prepareLaunch hook on launch spec (AW-03)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-mh20-"))
    dirs.push(dir)
    setEnv("FAKE_ACP_LOG", join(dir, "wire.ndjson"))
    let prepareCalled = 0
    const launchWithHook = {
      envOverride: "DEVIN_BIN",
      precedence: "configured-first" as const,
      defaultCommand: "devin",
      homeFallback: [{ base: "home" as const, relPath: ".local/bin/devin" }],
      argv: (bin: string) => [bin, "acp"],
      prepareLaunch: () => {
        prepareCalled++
      },
    }
    const view: EngineLaunchView = {
      id: "devin",
      launch: launchWithHook,
      dialect: devinDialect,
      copy: { install: "install the Devin CLI or set DEVIN_BIN" },
    }
    const engine = await spawnProfileEngine(view, FAKE_BIN)({ cwd: process.cwd(), events: {} })
    engines.push(engine)
    expect(prepareCalled).toBe(0)
  })
})

describe("REQ-HM-16 selected Antigravity engine provenance", () => {
  test("option, env and frozen identity-only launches never borrow the managed pin or its fs evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-antigravity-provenance-"))
    dirs.push(dir)
    const bin = realPathOf(FAKE_BIN)
    const configured = { optionBin: bin }
    const env = { AGY_ACP_BIN: bin }
    const resolved = resolveLaunch(antigravityProfile.launch, configured, dir, env)
    if (resolved.outcome.kind !== "resolved" || resolved.outcome.identity === undefined) throw new Error("fixture did not resolve")
    const { executable, argv, identity } = resolved.outcome
    const input = {
      cwd: dir,
      events: { onReadTextFile: async () => ({ content: "fixture" }) },
      hostPermissionAssertAvailable: true,
      fsTakeoverEvidence: {
        harness: "antigravity",
        acpBinary: { path: bin, version: "1.4.3", identity },
        readTextFile: true,
        evidence: "legacy false stamp",
      },
    }
    let configuredReads = 0
    const frozen = prepareProfileEngine(antigravityProfile, () => {
      configuredReads++
      throw new Error("frozen launch must not read live configuration")
    }, {})({
      ...input,
      launch: { kind: "resolved", executable, argv, identity },
    })
    expect(configuredReads).toBe(0)
    for (const prepared of [
      prepareProfileEngine(antigravityProfile, bin, {})(input),
      prepareProfileEngine(antigravityProfile, "/an/ignored/selection", env)(input),
      frozen,
    ]) {
      expect(prepared.acpBinaryProvenance).toEqual({ path: bin, version: null, identity })
      expect(prepared.clientCapabilities.fs.readTextFile).toBe(false)
    }
  })

  test("both engine paths stamp the verified managed manifest and refuse a changed companion", async () => {
    const dir = realPathOf(mkdtempSync(join(tmpdir(), "engine-antigravity-managed-")))
    dirs.push(dir)
    const bin = join(dir, "agy_acp_server.par")
    const helper = join(dir, "localharness_external")
    const primaryBytes = "#!/bin/sh\nexit 73\n"
    const helperBytes = "fixture helper"
    const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex")
    writeFileSync(bin, primaryBytes, { mode: 0o755 })
    writeFileSync(helper, helperBytes)
    const view: EngineLaunchView = {
      ...antigravityProfile,
      launch: {
        ...antigravityProfile.launch,
        managedInstall: bin,
        managedInstallFor: undefined,
        managedManifest: () => ({
          binary: "agy_acp_server.par",
          members: [
            { name: "agy_acp_server.par", sha256: sha(primaryBytes) },
            { name: "localharness_external", sha256: sha(helperBytes) },
          ],
        }),
      },
    }
    const isolatedEnv = { PATH: "", HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir }
    const resolved = resolveLaunch(view.launch, {}, dir, isolatedEnv)
    if (resolved.outcome.kind !== "resolved") throw new Error("fixture did not resolve")
    const launch = resolved.outcome
    const prepare = prepareProfileEngine(view, undefined, isolatedEnv)
    const input = { cwd: dir, events: {} }
    const prepared = prepare(input)
    const expectedVersion =
      antigravityProfile.launch.acpVersionForTarget?.(process.platform, process.arch) ??
      antigravityProfile.launch.acpVersion ??
      null
    expect(prepared.acpBinaryProvenance).toMatchObject({
      path: bin,
      version: expectedVersion,
      identity: { sha256: sha(primaryBytes), dependencies: [expect.objectContaining({ sha256: sha(helperBytes) })] },
    })
    expect(prepare({ ...input, launch }).acpBinaryProvenance).toEqual(prepared.acpBinaryProvenance)
    // Finding #9: cold-restart frozen managed launch (without acpBinarySource/Version) verifies managed manifest and preserves target version.
    const legacyLaunch = { kind: "resolved" as const, executable: launch.executable, argv: launch.argv, identity: launch.identity }
    expect(prepare({ ...input, launch: legacyLaunch }).acpBinaryProvenance.version).toBe(expectedVersion)

    writeFileSync(helper, "altered helper")
    expect(() => prepare(input)).toThrow(/integrity/i)
    expect(() => prepare({ ...input, launch })).toThrow(/artifact changed/i)
    await expect(prepared.spawn()).rejects.toThrow(/artifact changed/i)
  })
})

// MH-25 (REQ-SETUP-22 / REQ-HARN-08): the one final subprocess boundary —
// the env actually handed to the spawned ACP child. A bounded classifier
// over KNOWN non-vendor secret surfaces excludes the `DEVIN_CLOUD` (owner
// decision D2), npm publishing-credential and host/cloud token surfaces
// while the spawned harness's own vendor contract env, OS-inherited vars
// and unknown non-secret workspace vars pass through verbatim. `.env`
// files are never opened or sourced anywhere on the launch path. The
// dedicated spawn-env fixture records the child's real env;
// `bun --env-file=/dev/null` stops the fixture's own runtime from
// auto-loading a `.env` in its cwd so every captured key came from the
// parent's boundary.
const spawnEnvView = (capture: string, dialect: WireDialect = devinDialect): EngineLaunchView => ({
  id: "devin",
  launch: {
    envOverride: "DEVIN_BIN",
    precedence: "configured-first",
    defaultCommand: "devin",
    homeFallback: [{ base: "home", relPath: ".local/bin/devin" }],
    argv: (bin) => [process.execPath, "--env-file=/dev/null", bin, `--capture=${capture}`],
  },
  dialect,
  copy: { install: "install the Devin CLI or set DEVIN_BIN" },
})

describe("MH-25 spawn env boundary", () => {
  const secondaryAuth = {
    CLAUDE_CODE_OAUTH_TOKEN: testToken("fake-", "claude"),
    ANTHROPIC_AUTH_TOKEN: testToken("fake-", "auth"),
    ANTHROPIC_FOUNDRY_API_KEY: testToken("fake-", "az"),
    GOOGLE_API_KEY: testToken("fake-", "google"),
    GOOGLE_APPLICATION_CREDENTIALS: "google-fixture.json",
    AGY_API_KEY: testToken("agy-", "fixture"),
    ANTIGRAVITY_API_KEY: testToken("fake-", "ag"),
    COPILOT_TOKEN: testToken("fake-", "cp"),
    COPILOT_API_KEY: testToken("fake-cp-", "api"),
    DEVIN_TOKEN: testToken("fake-", "devin"),
    DEVIN_AUTH_TOKEN: testToken("fake-", "da"),
    WINDSURF_TOKEN: testToken("fake-", "ws"),
    CURSOR_AUTH_TOKEN: testToken("fake-", "cursor"),
    GROK_API_KEY: testToken("fake-", "grok"),
    XAI_TOKEN: testToken("fake-", "xai"),
  }

  for (const profile of REGISTERED_PROFILES) {
    for (const source of ["ambient", "settings"]) {
      test(`isolated account uses only its own credentials (${profile.id}, ${source})`, async () => {
        const dir = mkdtempSync(join(tmpdir(), "engine-isolated-env-"))
        dirs.push(dir)
        const capture = join(dir, "env.ndjson")
        const accountId = "fixture-account"
        const osEnv = resolveCrossOsEnv()
        const resolvedBin = profile.launch.defaultCommand ?? "agy"
        const expectedKey =
          profile.accountIsolation?.resolveApiKeyEnvVar?.({ resolvedBin, platform: osEnv.platform }) ??
          profile.accountIsolation?.canonicalEnvVar
        if (expectedKey === undefined) throw new Error(`${profile.id} needs a canonical account key`)
        const settings = { HTTP_PROXY: "http://fixture.invalid", ...(source === "settings" ? secondaryAuth : {}) }
        const cache = createAccountLaunchCache({
          profiles: [profile],
          osEnv,
          settingsStore: {
            cachedHarnessEnv: () => settings,
            getAccountSecret: async () => "isolated-fixture-key",
          },
          accountsRootFor: () => join(dir, "accounts"),
          baseLaunchFor: () => ({}),
          effectiveBinaryFor: () => resolvedBin,
          resolvedConnectEnv: () => undefined,
        })
        await cache.syncFromAuthState(profile.id, {
          v: 1,
          harness: profile.id,
          state: "signed-in",
          recordedAt: "2026-12-07T10:00:00.000Z",
          authEpoch: 1,
          activeAccountId: accountId,
          accounts: [{
            accountId,
            label: "Fixture",
            recordedAt: "2026-12-07T10:00:00.000Z",
            oauthBinaryKind: "api-key",
            ownership: { kind: "steward-local" },
          }],
        })
        const launchEnv = {
          PATH: process.env.PATH,
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          SSL_CERT_FILE: join(dir, "fixture-ca.pem"),
          ...(source === "ambient" ? secondaryAuth : {}),
        }
        const prepare = prepareProfileEngine(
          { ...profile, launch: spawnEnvView(capture, profile.dialect).launch },
          SPAWN_ENV_FIXTURE,
          launchEnv,
          (id) => cache.extraEnvFor(profile.id, id),
          (id) => cache.accountIsolatesEnv(profile.id, id),
        )
        const engine = await prepare({ cwd: dir, events: {}, accountId }).spawn()
        engines.push(engine)
        const env = readCapturedEnv(capture)
        expect(env[expectedKey]).toBe("isolated-fixture-key")
        expect(env.HTTP_PROXY).toBe(settings.HTTP_PROXY)
        expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
        expect(env.SSL_CERT_FILE).toBe(launchEnv.SSL_CERT_FILE)
        expect(Object.keys(secondaryAuth).filter((key) => env[key] !== undefined)).toEqual([])
      })
    }
  }

  test("excludes known secret surfaces once while preserving vendor, OS and unknown workspace vars", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-mh25-env-"))
    dirs.push(dir)
    const capture = join(dir, "env.ndjson")
    // Ambient channel: every known non-vendor secret surface — D2's
    // DEVIN_CLOUD, the npm publishing class, host/cloud credential names,
    // .env loader carriers and the `*_TOKEN`/`*_SECRET` surfaces — plus
    // the review's widened classes (`*_SECRET_KEY`, `*_PWD`, `*_AUTH`,
    // `*_PAT`, `*_API_KEY`, `*_WEBHOOK_URL`, `*_JAAS_CONFIG`, DSN `_URI`s).
    setEnv("DEVIN_CLOUD", "mh25-cloud-sentinel")
    setEnv("NPM_FIXTURE_PUBLISH_KEY", "mh25-npm-sentinel")
    setEnv("DEVIN_DEPLOY_KEY", "mh25-deploy-sentinel")
    setEnv("NODE_AUTH_TOKEN", "mh25-node-auth-sentinel")
    setEnv("OPENAI_API_KEY", "mh25-openai-sentinel")
    setEnv("ANTHROPIC_API_KEY", "mh25-anthropic-sentinel")
    setEnv("GITHUB_TOKEN", "mh25-gh-sentinel")
    setEnv("AWS_SECRET_ACCESS_KEY", "mh25-aws-sentinel")
    setEnv("GCP_SERVICE_KEY", "mh25-gcp-sentinel")
    setEnv("DOTENV_PRIVATE_KEY", "mh25-dotenv-sentinel")
    setEnv("MH25_WORKSPACE_TOKEN", "mh25-suffix-sentinel")
    setEnv("DJANGO_SECRET_KEY", "mh25-django-sentinel")
    setEnv("MYSQL_PWD", "mh25-mysql-sentinel")
    setEnv("COMPOSER_AUTH", "mh25-composer-sentinel")
    setEnv("AZURE_DEVOPS_EXT_PAT", "mh25-pat-sentinel")
    setEnv("SENDGRID_API_KEY", "mh25-sendgrid-sentinel")
    setEnv("SLACK_WEBHOOK_URL", "mh25-webhook-sentinel")
    setEnv("KAFKA_JAAS_CONFIG", "mh25-jaas-sentinel")
    setEnv("POSTGRES_URI", "mh25-dsn-sentinel")
    // A devin engine must not inherit another vendor's credential env —
    // only the spawned harness's own secret-named contract env survives.
    setEnv("GEMINI_API_KEY", "mh25-gemini-foreign")
    setEnv("WINDSURF_API_KEY", "mh25-windsurf-preserved-devin")
    setEnv("AGY_ADC_AUTH", "mh25-adc-foreign")
    setEnv("GEMINI_HOME", join(dir, "gemini-home"))
    setEnv("DEVIN_MODEL", "swe-2")
    setEnv("DEVIN_PERMISSION_MODE", "bypass")
    setEnv("DEVIN_TOKEN", "mh25-devin-preserved")
    setEnv("ND_HOST_API", "mh25-nd-preserved")
    setEnv("MH25_WORKSPACE_VAR", "mh25-workspace-preserved")
    // Caller-copy channel: an injected env carrying a publishing key the
    // ambient process does not hold — the final merge must scrub both.
    setEnv("NPM_TOKEN", undefined)
    const callerEnv: NodeJS.ProcessEnv = { ...process.env, NPM_TOKEN: testToken("mh25-caller-npm", "-sentinel") }
    const engine = await spawnProfileEngine(spawnEnvView(capture), SPAWN_ENV_FIXTURE, callerEnv)({ cwd: dir, events: {} })
    engines.push(engine)
    const env = readCapturedEnv(capture)
    for (const key of [
      "DEVIN_CLOUD",
      "NPM_FIXTURE_PUBLISH_KEY",
      "DEVIN_DEPLOY_KEY",
      "NODE_AUTH_TOKEN",
      "NPM_TOKEN",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "GCP_SERVICE_KEY",
      "DOTENV_PRIVATE_KEY",
      "MH25_WORKSPACE_TOKEN",
      "DJANGO_SECRET_KEY",
      "MYSQL_PWD",
      "COMPOSER_AUTH",
      "AZURE_DEVOPS_EXT_PAT",
      "SENDGRID_API_KEY",
      "SLACK_WEBHOOK_URL",
      "KAFKA_JAAS_CONFIG",
      "POSTGRES_URI",
      "GEMINI_API_KEY",
      "AGY_ADC_AUTH",
      "DEVIN_TOKEN",
      "WINDSURF_API_KEY",
    ]) {
      expect(env[key]).toBeUndefined()
    }
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.HOME).toBe(process.env.HOME)
    expect(env.GEMINI_HOME).toBe(join(dir, "gemini-home"))
    expect(env.DEVIN_MODEL).toBe("swe-2")
    expect(env.DEVIN_PERMISSION_MODE).toBe("bypass")
    expect(env.ND_HOST_API).toBe("mh25-nd-preserved")
    expect(env.MH25_WORKSPACE_VAR).toBe("mh25-workspace-preserved")
  })

  test("an antigravity engine keeps non-secret runtime env and drops ambient credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-mh25-env-agy-"))
    dirs.push(dir)
    const capture = join(dir, "env.ndjson")
    setEnv("GEMINI_API_KEY", "mh25-gemini-preserved")
    setEnv("GEMINI_HOME", join(dir, "gemini-home"))
    setEnv("GOOGLE_APPLICATION_CREDENTIALS", "mh25-gac-preserved")
    setEnv("AGY_ADC_AUTH", "mh25-adc-preserved")
    setEnv("WINDSURF_API_KEY", "mh25-windsurf-foreign")
    setEnv("ND_HOST_API", "mh25-nd-preserved")
    setEnv("DEVIN_TOKEN", "mh25-devin-foreign")
    setEnv("DEVIN_API_KEY", "mh25-devin-key-foreign")
    setEnv("OPENAI_API_KEY", "mh25-openai-sentinel")
    setEnv("GCP_SERVICE_KEY", "mh25-gcp-inline-sa")
    const engine = await spawnProfileEngine(spawnEnvView(capture, antigravityDialect), SPAWN_ENV_FIXTURE)({ cwd: dir, events: {} })
    engines.push(engine)
    const env = readCapturedEnv(capture)
    for (const key of [
      "DEVIN_TOKEN",
      "DEVIN_API_KEY",
      "WINDSURF_API_KEY",
      "OPENAI_API_KEY",
      "GCP_SERVICE_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "AGY_ADC_AUTH",
    ]) {
      expect(env[key]).toBeUndefined()
    }
    expect(env.GEMINI_HOME).toBe(join(dir, "gemini-home"))
    expect(env.ND_HOST_API).toBe("mh25-nd-preserved")
    expect(env.PATH).toBe(process.env.PATH)
  })

  test("a synthetic .env in the spawn cwd is never opened or sourced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-mh25-dotenv-"))
    dirs.push(dir)
    const capture = join(dir, "env.ndjson")
    // A dedicated synthetic .env: never opened, never sourced. Its unique
    // key is absent from the ambient process env, so any presence in the
    // child's env would mean the launch path read it in.
    writeFileSync(join(dir, ".env"), "MH25_DOTENV_VALUE=leaked-from-dotenv\nDEVIN_CLOUD=from-dotenv\n")
    setEnv("MH25_DOTENV_VALUE", undefined)
    const engine = await spawnProfileEngine(spawnEnvView(capture), SPAWN_ENV_FIXTURE)({ cwd: dir, events: {} })
    engines.push(engine)
    const env = readCapturedEnv(capture)
    expect(env.MH25_DOTENV_VALUE).toBeUndefined()
    // A `.env` that IS a directory fails any file open with EISDIR — the
    // launch path never touches it, so the spawn still succeeds.
    const dir2 = mkdtempSync(join(tmpdir(), "engine-launch-mh25-dotenv-dir-"))
    dirs.push(dir2)
    mkdirSync(join(dir2, ".env"))
    const capture2 = join(dir2, "env.ndjson")
    const engine2 = await spawnProfileEngine(spawnEnvView(capture2), SPAWN_ENV_FIXTURE)({ cwd: dir2, events: {} })
    engines.push(engine2)
    expect(readCapturedEnv(capture2).MH25_DOTENV_VALUE).toBeUndefined()
  })
})

interface WireFrame {
  readonly direction?: "in" | "out"
  readonly msg?: {
    readonly method?: string
    readonly params?: {
      readonly clientCapabilities?: {
        readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean }
        readonly terminal?: boolean
        readonly session?: { readonly configOptions?: { readonly boolean?: Record<string, never> } }
      }
    }
  }
}

const readInitializeCaps = (logPath: string) => {
  const frames = readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as WireFrame)
  const initFrame = frames.find((f) => f.direction === "in" && f.msg?.method === "initialize")
  return initFrame?.msg?.params?.clientCapabilities
}

const makeFsLaunchView = (id = "devin", acpVersion: string | undefined = "1.2.3"): EngineLaunchView => ({
  id,
  launch: {
    envOverride: "DEVIN_BIN",
    precedence: "configured-first",
    defaultCommand: "devin",
    homeFallback: [{ base: "home", relPath: ".local/bin/devin" }],
    argv: (bin) => [bin, "acp"],
    ...(acpVersion === undefined ? {} : { acpVersion }),
  },
  dialect: devinDialect,
  copy: { install: "install the Devin CLI or set DEVIN_BIN" },
})

const trustedQualificationFor = (
  binPath: string,
  cwd: string,
  overrides: Partial<Parameters<typeof buildSyntheticTrustedQualification>[0]> = {},
) => {
  const canonical = realPathOf(binPath)
  const identity = readArtifactIdentity(canonical, [])
  return buildSyntheticTrustedQualification({
    harnessId: "devin",
    dialectId: devinDialect.id,
    version: "1.2.3",
    executableSha256: identity.sha256,
    resolvedBin: canonical,
    argv: [canonical, "acp"],
    cwd,
    effectiveMode: "default",
    rules: [],
    actions: [
      ["read", "ask"],
      ["read", "deny"],
      ["edit", "ask"],
      ["edit", "deny"],
      ["external_directory", "ask"],
      ["external_directory", "deny"],
    ],
    ...overrides,
  })
}

describe("NBR-08 prepared engine launch and evidenced fs capability takeover (REQ-NBR-03, PROH-13)", () => {
  test("matched trusted QualificationReceipt + installed handlers + hostPermissionAssertAvailable advertises fs capabilities on initialize and exposes host-owned ask-mediated coverage channel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-nbr08-match-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    setEnv("FAKE_ACP_LOG", log)

    const view = makeFsLaunchView("devin", "1.2.3")
    const trusted = trustedQualificationFor(FAKE_BIN, dir)
    const prepare = prepareProfileEngine(view, FAKE_BIN)
    const prepared = prepare({
      cwd: dir,
      events: {
        onReadTextFile: async () => ({ content: "ok" }),
        onWriteTextFile: async () => ({}),
      },
      hostPermissionAssertAvailable: true,
      qualificationVerifier: trusted.verifier,
      qualificationRoute: trusted.routeContext,
    })

    expect(prepared.clientCapabilities).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
    })
    expect(prepared.acpBinaryProvenance.path).toBe(realPathOf(FAKE_BIN))
    expect(prepared.acpBinaryProvenance.version).toBeNull()
    expect(prepared.foreignCoverage.channels).toMatchObject([
      {
        id: "client-fs",
        actions: ["read", "edit", "external_directory"],
        askMediation: "host-owned",
        denyInterception: true,
        denyActions: ["read", "edit", "external_directory"],
      },
    ])

    const engine = await prepared.spawn()
    engines.push(engine)
    expect(engine.clientCapabilities).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
    })
    expect(readInitializeCaps(log)).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    })
  })

  test("forged caller fsTakeoverEvidence, mismatched receipt fields, missing handler, or absent hostPermissionAssertAvailable keeps fs false while still allowing ordinary unrestricted spawn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-nbr08-mismatch-"))
    dirs.push(dir)
    const view = makeFsLaunchView("devin", "1.2.3")
    const prepare = prepareProfileEngine(view, FAKE_BIN)
    const trusted = trustedQualificationFor(FAKE_BIN, dir)
    const handlers = {
      onReadTextFile: async () => ({ content: "ok" }),
      onWriteTextFile: async () => ({}),
    }

    const cases: ReadonlyArray<{
      readonly label: string
      readonly verifier?: BundleQualificationVerifier
      readonly route?: RouteQualificationContext
      readonly forgedEvidence?: EngineFsTakeoverEvidence
      readonly hostAssert: boolean
      readonly events: {
        readonly onReadTextFile?: typeof handlers.onReadTextFile
        readonly onWriteTextFile?: typeof handlers.onWriteTextFile
      }
      readonly clientCapabilities?: { readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean } }
      readonly expectedRead: boolean
      readonly expectedWrite: boolean
    }> = [
      {
        label: "absent verifier even when caller passes clientCapabilities.fs=true",
        hostAssert: true,
        events: handlers,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "caller-injected fsTakeoverEvidence alone confers zero coverage (V1)",
        forgedEvidence: {
          harness: "devin",
          acpBinary: { path: realPathOf(FAKE_BIN), version: null, identity: readArtifactIdentity(realPathOf(FAKE_BIN), []) },
          readTextFile: true,
          writeTextFile: true,
          evidence: "untrusted caller assertion",
        },
        hostAssert: true,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "forged verifier object not created by trusted registry",
        verifier: { harnessId: "devin", receiptCount: 1 },
        route: trusted.routeContext,
        hostAssert: true,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "wrong harness id in receipt",
        verifier: trustedQualificationFor(FAKE_BIN, dir, { harnessId: "antigravity" }).verifier,
        route: trusted.routeContext,
        hostAssert: true,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "wrong binary path in receipt launchDigest",
        verifier: trustedQualificationFor(FAKE_BIN, dir, { resolvedBin: join(dir, "other-binary") }).verifier,
        route: trusted.routeContext,
        hostAssert: true,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "wrong version in receipt",
        verifier: trustedQualificationFor(FAKE_BIN, dir, { version: "9.9.9" }).verifier,
        route: trusted.routeContext,
        hostAssert: true,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "wrong sha256 digest in receipt",
        verifier: trustedQualificationFor(FAKE_BIN, dir, { executableSha256: "0".repeat(64) }).verifier,
        route: trusted.routeContext,
        hostAssert: true,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "mismatched dependencyDigest in receipt",
        verifier: trustedQualificationFor(FAKE_BIN, dir, { dependencyEntries: [["dep/other.js", "a".repeat(64)]] }).verifier,
        route: trusted.routeContext,
        hostAssert: true,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "hostPermissionAssertAvailable is false",
        verifier: trusted.verifier,
        route: trusted.routeContext,
        hostAssert: false,
        events: handlers,
        expectedRead: false,
        expectedWrite: false,
      },
      {
        label: "missing onWriteTextFile handler enables only readTextFile",
        verifier: trusted.verifier,
        route: trusted.routeContext,
        hostAssert: true,
        events: { onReadTextFile: handlers.onReadTextFile },
        expectedRead: true,
        expectedWrite: false,
      },
    ]

    for (const c of cases) {
      const prepared = prepare({
        cwd: dir,
        events: c.events,
        hostPermissionAssertAvailable: c.hostAssert,
        ...(c.forgedEvidence === undefined ? {} : { fsTakeoverEvidence: c.forgedEvidence }),
        ...(c.verifier === undefined ? {} : { qualificationVerifier: c.verifier }),
        ...(c.route === undefined ? {} : { qualificationRoute: c.route }),
        ...(c.clientCapabilities === undefined ? {} : { clientCapabilities: c.clientCapabilities }),
      })
      expect(prepared.clientCapabilities, c.label).toEqual({
        fs: { readTextFile: c.expectedRead, writeTextFile: c.expectedWrite },
      })
      if (!c.expectedRead && !c.expectedWrite) {
        expect(prepared.foreignCoverage.channels, c.label).toEqual([])
      } else {
        expect(prepared.foreignCoverage.channels, c.label).toMatchObject([
          {
            id: "client-fs",
            actions: ["read"],
            askMediation: "host-owned",
            denyInterception: true,
            denyActions: ["read"],
          },
        ])
      }
    }

    const log = join(dir, "unrestricted-wire.ndjson")
    setEnv("FAKE_ACP_LOG", log)
    const unrestrictedPrepared = prepare({
      cwd: dir,
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: trustedQualificationFor(FAKE_BIN, dir, { harnessId: "antigravity" }).verifier,
      qualificationRoute: trusted.routeContext,
    })
    const engine = await unrestrictedPrepared.spawn()
    engines.push(engine)
    expect(readInitializeCaps(log)).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    })
  })

  test("prepared launch freezes the resolved executable and rejects before initialize if the binary bytes mutate between prepare and spawn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-nbr08-toctou-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    setEnv("FAKE_ACP_LOG", log)

    const binCopy = join(dir, "fake-devin-copy")
    copyFileSync(FAKE_BIN, binCopy)
    chmodSync(binCopy, 0o755)

    const view = makeFsLaunchView("devin", "1.2.3")
    const trusted = trustedQualificationFor(binCopy, dir)
    const prepare = prepareProfileEngine(view, () => ({ optionBin: currentBin }))
    let currentBin = binCopy

    const prepared = prepare({
      cwd: dir,
      events: {
        onReadTextFile: async () => ({ content: "ok" }),
        onWriteTextFile: async () => ({}),
      },
      hostPermissionAssertAvailable: true,
      qualificationVerifier: trusted.verifier,
      qualificationRoute: trusted.routeContext,
    })
    expect(prepared.clientCapabilities).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
    })

    // Retargeting configuredBin after prepare() must NOT steer prepared.spawn() to a different binary.
    currentBin = join(dir, "nonexistent-retargeted-bin")

    // Mutating the prepared binary on disk before spawn() must fail closed before any ACP initialize frame is sent.
    writeFileSync(binCopy, "#!/bin/sh\necho tampered\n")
    chmodSync(binCopy, 0o755)

    await expect(prepared.spawn()).rejects.toThrow(/artifact changed since launch was resolved/i)
  })
})
