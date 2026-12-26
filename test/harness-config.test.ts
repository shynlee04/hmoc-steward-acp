import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index"
import { parseAcpJson } from "../src/acp"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import {
  DEFAULT_POLICY_SCOPE,
  parseSetupOptions,
  resolveOptionsBin,
  resolveOptionsBridgeMode,
} from "../src/project-options"
import { pluginHostDouble } from "./support/plugin-host"
import { testToken } from "./support/test-tokens"

describe("native harness options", () => {
  test("declares only executable paths and bridge", () => {
    expect(DEFAULT_POLICY_SCOPE.registered).toEqual([
      "devin",
      "antigravity",
      "claude-acp",
      "cursor",
      "github-copilot",
    ])
    expect(devinProfile.options).toEqual({ bin: "devin_bin" })
    expect(antigravityProfile.options).toEqual({ bin: "antigravity_bin" })
  })

  test("maps legacy harnesses.claude onto claude-acp with deprecation warning and warns-and-ignores retired runtimeVariant", () => {
    const legacy = parseSetupOptions({ harnesses: { claude: { bin: "/opt/claude-acp", bridge: false } } })
    expect(resolveOptionsBin(legacy, "claude-acp", "claude_bin")).toBe("/opt/claude-acp")
    expect(resolveOptionsBridgeMode(legacy, "claude-acp")).toBe(false)
    expect(legacy.warnings).toContainEqual(expect.stringContaining("harnesses.claude is deprecated"))

    const copilotLs = parseSetupOptions({
      harnesses: { "github-copilot": { runtimeVariant: "language-server" } },
    })
    expect(copilotLs.harnesses?.["github-copilot"]).toEqual({})
    expect(Object.hasOwn(copilotLs.harnesses?.["github-copilot"] ?? {}, "runtimeVariant")).toBe(false)
    expect(copilotLs.warnings).toContainEqual(expect.stringContaining("runtimeVariant"))
    expect(copilotLs.warnings).toContainEqual(expect.stringContaining("@github/copilot --acp"))

    const copilotCli = parseSetupOptions({
      harnesses: { "github-copilot": { runtimeVariant: "cli" } },
    })
    expect(copilotCli.harnesses?.["github-copilot"]).toEqual({})
    expect(copilotCli.warnings).toContainEqual(expect.stringContaining("@github/copilot --acp"))
  })

  test("resolves nested and flat executable aliases to one value", () => {
    const nested = parseSetupOptions({ harnesses: { devin: { bin: "/nested/devin", bridge: true } } })
    expect(resolveOptionsBin(nested, "devin", "devin_bin")).toBe("/nested/devin")
    expect(resolveOptionsBridgeMode(nested, "devin")).toBe(true)

    const flat = parseSetupOptions({ devin_bin: "/flat/devin" })
    expect(resolveOptionsBin(flat, "devin", "devin_bin")).toBe("/flat/devin")
    expect(resolveOptionsBridgeMode(flat, "devin")).toBe(true)

    const sameAuto = parseSetupOptions({ harnesses: { devin: { bridge: "same-provider-auto" } } })
    expect(resolveOptionsBridgeMode(sameAuto, "devin")).toBe("same-provider-auto")
  })

  test("diagnoses unknown harness configuration, accepts the Copilot provider ID, and warns-and-ignores runtimeVariant on any harness", () => {
    const setup = parseSetupOptions({
      harnesses: {
        "github-copilot-acp": { bin: "/opt/copilot", runtimeVariant: "language-server" },
        devin: { bridg: false, runtimeVariant: "cli" },
        "misspelled-harness": { bin: "/unused" },
      },
    })
    expect(setup.harnesses?.["github-copilot"]).toEqual({ bin: "/opt/copilot" })
    expect(setup.harnesses?.["misspelled-harness"]).toBeUndefined()
    expect(setup.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("harnesses.github-copilot-acp.runtimeVariant"),
      expect.stringContaining("@github/copilot --acp"),
      expect.stringContaining("harnesses.devin.runtimeVariant"),
      expect.stringContaining("harnesses.devin.bridg"),
      expect.stringContaining("harnesses.misspelled-harness"),
    ]))
  })

  test("rejects conflicting executable aliases and malformed overlays", () => {
    expect(() => parseSetupOptions({ devin_bin: "/a", harnesses: { devin: { bin: "/b" } } }))
      .toThrow("conflicts with harnesses.devin.bin")
    expect(() => parseSetupOptions({ harnesses: { devin: { bin: " " } } }))
      .toThrow("must be a non-empty string path")
    expect(() => parseSetupOptions({ harnesses: { devin: { bridge: "yes" } } }))
      .toThrow("must be a boolean")
  })

  test("resolves the flat Antigravity executable alias", () => {
    const flat = parseSetupOptions({ antigravity_bin: "/flat/antigravity" })
    expect(resolveOptionsBin(flat, "antigravity", "antigravity_bin")).toBe("/flat/antigravity")
    expect(flat.values).toEqual({ antigravity_bin: "/flat/antigravity" })
    expect(flat.otherKeys).toEqual([])
  })

  test("rejects malformed flat Devin executable aliases", () => {
    for (const value of [42, null, undefined, " "]) {
      expect(() => parseSetupOptions({ devin_bin: value })).toThrow("devin_bin must be a non-empty string path")
    }
  })

  test("rejects malformed flat Antigravity executable aliases", () => {
    for (const value of [true, null, undefined, " "]) {
      expect(() => parseSetupOptions({ antigravity_bin: value })).toThrow("antigravity_bin must be a non-empty string path")
    }
  })

  test("warns and ignores retired harnesses.<id>.models while defaulting omitted bridge to true", () => {
    const parsed = parseSetupOptions({
      harnesses: {
        devin: { bin: "/nested/devin", models: ["swe-2#max"] },
        antigravity: { models: ["gemini-4-hydrogen#xhigh"] },
      },
    })
    expect(resolveOptionsBin(parsed, "devin", "devin_bin")).toBe("/nested/devin")
    expect(resolveOptionsBridgeMode(parsed, "devin")).toBe(true)
    expect(resolveOptionsBridgeMode(parsed, "antigravity")).toBe(true)
    expect(parsed.warnings).toHaveLength(2)
    expect(parsed.warnings[0]).toContain("harnesses.devin.models")
    expect(parsed.warnings[1]).toContain("harnesses.antigravity.models")
  })

  test("refuses every other retired setup and delegation facet by name", () => {
    const retired = [
      { delegate_model: "swe-2" },
      { delegate_thinking: "high" },
      { delegate_approve: "allow_once" },
      { harness_rank: ["devin"] },
      { harnesses: { devin: { thinking: "high" } } },
      { harnesses: { devin: { enabled: false } } },
      { harnesses: { devin: { permissionPolicy: "deny" } } },
    ]
    for (const options of retired) expect(() => parseSetupOptions(options)).toThrow("is retired")
  })

  test("keeps unrelated host options visible without interpreting them", () => {
    const parsed = parseSetupOptions({ unrelated: "value", devin_bin: "/devin" })
    expect(parsed.otherKeys).toEqual(["unrelated"])
    expect(parsed.values).toEqual({ unrelated: "value", devin_bin: "/devin" })
  })

  test("rejects credential-shaped top-level and harness-scoped keys fail-closed while allowing benign future keys", () => {
    const topLevelCredKeys = [
      "apiKey",
      "api_key",
      "accessToken",
      "access_token",
      "authToken",
      "auth_token",
      "oauthToken",
      "oauth_token",
      "token",
      "password",
      "passwd",
      "secret",
      "clientSecret",
      "client_secret",
      "privateKey",
      "private_key",
      "DEVIN_API_KEY",
      "COPILOT_GITHUB_TOKEN",
      "APP_SECRET",
      "DB_PASSWORD",
      "USER_PASSWD",
      "SSH_PRIVATE_KEY",
      "devinApiKey",
      "googleAccessToken",
      "serviceAuthToken",
      "vendorOauthToken",
      "vendorOAuthToken",
      "appClientSecret",
      "sshPrivateKey",
      "adminPassword",
      "webhookSecret",
      "githubToken",
      "copilotGithubToken",
      "bearerToken",
      "apiToken",
      "secretKey",
      "secret_key",
      "SECRET_KEY",
      "awsSecretAccessKey",
      "devinAPIKey",
    ]
    for (const key of topLevelCredKeys) {
      expect(() => parseSetupOptions({ [key]: "dummy-value" })).toThrow(
        `hmoc-steward-acp plugin option ${key} looks like a credential — do not store credentials in opencode.json; configure harness-scoped credentials via /acp-harnesses or vendor CLI sign-in`,
      )
    }

    const nestedCredKeys: ReadonlyArray<readonly [string, string]> = [
      ["devin", "apiKey"],
      ["devin", "DEVIN_API_KEY"],
      ["cursor", "token"],
      ["antigravity", "clientSecret"],
      ["claude", "password"],
      ["github-copilot", "auth_token"],
      ["devin", "sshPrivateKey"],
    ]
    for (const [harnessId, key] of nestedCredKeys) {
      expect(() => parseSetupOptions({ harnesses: { [harnessId]: { [key]: "dummy-value" } } })).toThrow(
        `hmoc-steward-acp plugin option harnesses.${harnessId}.${key} looks like a credential — do not store credentials in opencode.json; configure harness-scoped credentials via /acp-harnesses or vendor CLI sign-in`,
      )
    }

    const benign = parseSetupOptions({
      futureTopLevelFlag: true,
      experimentalHint: "beta",
      maxTokens: 4096,
      hotkey: "ctrl+k",
      harnesses: {
        devin: {
          futureTimeoutMs: 5000,
          experimentalMode: "fast",
        },
        cursor: {
          futureOption: { nested: true },
        },
      },
    })
    expect(benign.otherKeys).toEqual(["experimentalHint", "futureTopLevelFlag", "hotkey", "maxTokens"])
    expect(benign.warnings.length).toBeGreaterThanOrEqual(7)
  })
})

describe("plugin.setup deprecated option warnings and best-effort bridgeJournal", () => {
  const dirs: string[] = []
  const teardowns: Array<() => void | Promise<void>> = []
  const spies: Array<{ mockRestore(): void }> = []
  let savedBridgeLog: string | undefined
  let hadBridgeLog = false

  afterEach(async () => {
    for (const spy of spies.splice(0)) spy.mockRestore()
    for (const teardown of teardowns.splice(0)) await Promise.resolve(teardown()).catch(() => {})
    if (hadBridgeLog) process.env.ND_BRIDGE_LOG = savedBridgeLog
    else delete process.env.ND_BRIDGE_LOG
    hadBridgeLog = false
    savedBridgeLog = undefined
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const setBridgeLog = (value: string): void => {
    if (!hadBridgeLog) {
      hadBridgeLog = "ND_BRIDGE_LOG" in process.env
      savedBridgeLog = process.env.ND_BRIDGE_LOG
    }
    process.env.ND_BRIDGE_LOG = value
  }

  test("plugin.setup emits retired harnesses.devin.models warning to both console.warn and ND_BRIDGE_LOG, and succeeds when ND_BRIDGE_LOG is unwritable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-config-setup-"))
    dirs.push(dir)

    // 1. Unwritable ND_BRIDGE_LOG (nonexistent parent directory): setup MUST succeed without throwing.
    const warnSpyUnwritable = spyOn(console, "warn").mockImplementation(() => {})
    spies.push(warnSpyUnwritable)
    setBridgeLog(join(dir, "nonexistent-parent", "bridge.ndjson"))
    const hostUnwritable = pluginHostDouble({
      directory: dir,
      options: { harnesses: { devin: { models: ["swe-2#max"] } } },
    })
    const stop1 = await plugin.setup(hostUnwritable.context)
    if (typeof stop1 === "function") teardowns.push(stop1)
    expect(warnSpyUnwritable.mock.calls.flat().join("\n")).toContain("harnesses.devin.models")

    // 2. Writable ND_BRIDGE_LOG: BOTH console.warn AND ND_BRIDGE_LOG receive the deprecation warning.
    warnSpyUnwritable.mockClear()
    const writableLog = join(dir, "bridge.ndjson")
    setBridgeLog(writableLog)
    const hostWritable = pluginHostDouble({
      directory: dir,
      options: { harnesses: { devin: { models: ["swe-2#max"] } } },
    })
    const stop2 = await plugin.setup(hostWritable.context)
    if (typeof stop2 === "function") teardowns.push(stop2)
    expect(warnSpyUnwritable.mock.calls.flat().join("\n")).toContain("harnesses.devin.models")
    const entries = readFileSync(writableLog, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const parsed = parseAcpJson(JSON.parse(line))
        if (parsed === undefined || parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`expected JSON object log line, got ${line}`)
        }
        return parsed
      })
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: "setup-option-warning",
        warning: expect.stringContaining("harnesses.devin.models"),
      }),
    )
  })

  test("CS-SEC-01 rejects credential-shaped keys inside unknown harness blocks", () => {
    expect(() =>
      parseSetupOptions({
        harnesses: {
          "unknown-harness": { api_key: testToken("sk-", "leaked-secret") },
        },
      }),
    ).toThrow(/harnesses\.unknown-harness\.api_key/)
    expect(() =>
      parseSetupOptions({
        harnesses: {
          "custom-vendor": { authToken: testToken("tok-", "leaked") },
        },
      }),
    ).toThrow(/harnesses\.custom-vendor\.authToken/)
  })
})
