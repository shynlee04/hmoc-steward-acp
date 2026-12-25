import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { validateGuiManifestSource } from "../scripts/build-npm"
import { classifyOpenCodeHostVersion } from "../src/host-detect-fold.mjs"
import { findNode, mountPsychoscriptGui, nodeText, type GuiHarness, type GuiNode, type GuiRpcHandler } from "./support/psychoscript-gui"
import { testToken } from "./support/test-tokens"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const IS_PRIVATE_CHECKOUT = existsSync(join(ROOT, ".publicignore"))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const readJsonRecord = (rel: string): Record<string, unknown> => {
  const raw: unknown = JSON.parse(readFileSync(join(ROOT, rel), "utf8"))
  if (!isRecord(raw)) throw new Error(`${rel} is not a JSON object`)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) out[key] = value
  return out
}

const field = (input: unknown, key: string): unknown =>
  isRecord(input) ? input[key] : undefined

const providersFixture = (): ReadonlyArray<Record<string, unknown>> => [
  {
    harnessId: "antigravity",
    providerId: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    version: "1.6.1",
    binaryPath: "/usr/local/bin/agy",
    detectedBinaryPath: "/usr/local/bin/agy",
    bridgeMode: "same-provider",
    authKind: "oauth-personal",
    authStatus: "signed-in",
    accounts: [
      { accountId: "acc_connect", label: "alice@connect.example", active: true, recordedAt: "2026-12-10T00:00:00Z", ownership: "opencode-connect" },
      { accountId: "acc_local", label: "bob@local.example", active: false, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" },
    ],
    env: [{ key: "AGY_TOKEN", scope: { kind: "harness", harnessId: "antigravity" }, value: null, isSecret: true, hasValue: true }],
    updateState: { status: "available", availableVersion: "1.6.2" },
    canApplyUpdate: true,
    canUpdateFromSource: true,
  },
  {
    harnessId: "devin",
    providerId: "devin",
    displayName: "Devin",
    enabled: true,
    version: "3000.16.16",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/devin",
    bridgeMode: true,
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "idle" },
    runtimeVariant: "cli",
    canApplyUpdate: true,
    canUpdateFromSource: true,
  },
  {
    harnessId: "github-copilot",
    providerId: "github-copilot-acp",
    displayName: "GitHub Copilot",
    enabled: true,
    version: "1.0.129",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/copilot",
    bridgeMode: "same-provider",
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "idle" },
    runtimeVariant: "cli",
  },
]

const denyFixture = (): ReadonlyArray<Record<string, unknown>> => [
  {
    id: "d_a",
    harnessId: "antigravity",
    projectRoot: "/tmp/proj",
    accountId: "default",
    action: "bash",
    resource: "rm -rf /tmp/a",
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
  },
]

const createRpc = (): Record<string, GuiRpcHandler> => ({
  "providers.list": () => ({
    hostLabel: "test-host",
    lastCheckedAt: null,
    providers: providersFixture(),
    capabilities: { canAddHarness: true, canApplyUpdate: true, canUpdateFromSource: true },
  }),
  "providers.permissions.listDenies": () => ({ denies: denyFixture() }),
  "providers.setEnabled": (input) => ({ provider: { ...providersFixture()[0], enabled: field(input, "enabled") === true } }),
  "providers.setBinaryPath": () => ({ provider: providersFixture()[0] }),
  "providers.setBridgeMode": () => ({ provider: providersFixture()[0] }),
  "providers.setRuntimeVariant": () => ({ provider: providersFixture()[1] }),
  "providers.checkUpdates": () => ({
    checkedAt: "2026-12-21T00:00:00Z",
    updates: { antigravity: { status: "available", availableVersion: "1.6.2" } },
  }),
  "providers.update": () => ({ harnessId: "antigravity", version: "1.6.2", updateState: { status: "idle" } }),
  "providers.env.set": (input) => ({
    entry: {
      key: field(input, "key"),
      scope: field(input, "envScope"),
      value: null,
      isSecret: field(input, "isSecret") === true,
      hasValue: true,
    },
  }),
  "providers.env.remove": () => ({ removed: true }),
  "providers.auth.start": (input) =>
    field(input, "methodId") === "api-key"
      ? { attemptId: "att_key", harnessId: "antigravity", mode: "key", status: "signed-in", account: { accountId: "acc_key", label: "Key Account", active: true, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" } }
      : { attemptId: "att_pending", harnessId: "antigravity", mode: "code", status: "pending", instructions: "Enter the verification code", url: "https://example.test/auth", copyCommand: "code --login" },
  "providers.auth.complete": () => ({
    harnessId: "antigravity",
    status: "signed-in",
    account: { accountId: "acc_new", label: "New Account", active: true, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" },
  }),
  "providers.auth.cancel": () => ({ harnessId: "antigravity", cancelled: true }),
  "providers.auth.switchAccount": () => ({
    harnessId: "antigravity",
    activeAccount: { accountId: "acc_local", label: "bob@local.example", active: true, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" },
  }),
  "providers.auth.renameAccount": () => ({
    harnessId: "antigravity",
    account: { accountId: "acc_local", label: "Bob Renamed", active: false, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" },
  }),
  "providers.auth.logout": () => ({ harnessId: "antigravity", signedOut: true }),
  "providers.permissions.clearDeny": () => ({ removed: true }),
  "providers.permissions.clearAllDenies": () => ({ removedCount: 1 }),
  "providers.add": () => ({
    provider: {
      harnessId: "custom-agent",
      providerId: "custom-agent",
      displayName: "Custom Agent",
      enabled: true,
      version: null,
      binaryPath: "/usr/local/bin/custom",
      detectedBinaryPath: null,
      bridgeMode: true,
      authKind: "external",
      authStatus: "unknown",
      accounts: [],
      env: [],
      updateState: { status: "idle" },
    },
  }),
})

const hasCall = (gui: GuiHarness, method: string): boolean =>
  gui.rpcCalls.some((call) => call.rpcId === "hmoc-steward.providers" && call.method === method)

const fieldText = (root: GuiNode, label: string): string => {
  const field = findNode(root, (node) => node.type === "field" && node.props["label"] === label)
  const editor = field?.props["editor"]
  return isRecord(editor) && typeof editor["Text"] === "function" ? String(Reflect.apply(editor["Text"], editor, [])) : ""
}

const switchChecked = (root: GuiNode, label: string): boolean =>
  findNode(root, (node) => node.type === "switch" && node.props["label"] === label)?.props["checked"] === true

describe("ACP-V2-59: OpenCode v2.6.6 alignment & Psychoscript Desktop GUI migration", () => {
  test("gui/plugin.toml is schema-valid contract 1.22, package exports plugin.toml, and retired Electron bundle wiring is gone", () => {
    const source = readFileSync(join(ROOT, "gui", "plugin.toml"), "utf8")
    const pkg = readJsonRecord("package.json")
    const pkgVersion = String(pkg["version"])
    const manifest = validateGuiManifestSource(source, { expectedVersion: pkgVersion })
    expect(manifest["id"]).toBe("hmoc-steward-acp")
    expect(manifest["name"]).toBe("ACP Harnesses")
    expect(manifest["version"]).toBe(pkgVersion)
    expect(manifest["contract"]).toBe("1.22")
    expect(manifest["entry"]).toBe("init.ts")
    expect(manifest["capabilities"]).toEqual(["server-rpc"])

    expect(() => validateGuiManifestSource(`id = "hmoc-steward-acp"\nname = "ACP Harnesses"\nversion = "${pkgVersion}"\n`)).toThrow("missing required field contract")
    expect(() => validateGuiManifestSource(source.replace('capabilities = ["server-rpc"]', 'capabilities = ["network"]'))).toThrow("must declare server-rpc")
    expect(() => validateGuiManifestSource(`${source}\nunknown = "x"\n`)).toThrow("unknown field unknown")
    expect(() => validateGuiManifestSource(source.replace(`version = "${pkgVersion}"`, 'version = "9.9.9"'), { expectedVersion: pkgVersion })).toThrow("does not match package.json")
    expect(() => validateGuiManifestSource(source.replace('capabilities = ["server-rpc"]', 'capabilities = ["nope"]'))).toThrow("invalid capabilities")

    const exportsMap = pkg["exports"]
    expect(isRecord(exportsMap) ? exportsMap["./gui-experimental"] : undefined).toBe("./gui/plugin.toml")
    const files = pkg["files"]
    expect(Array.isArray(files) ? files : []).toContain("gui")
    expect(Array.isArray(files) ? files : []).not.toContain("dist/gui-experimental.cjs")
    const activeHostVersion = classifyOpenCodeHostVersion("2.1.4").testedBaseline
    expect(classifyOpenCodeHostVersion(activeHostVersion)).toMatchObject({ supported: true, status: "supported", verdict: "consistent" })
    const devDeps = pkg["devDependencies"]
    expect(isRecord(devDeps) ? devDeps["@opencode/plugin"] : undefined).toBe(activeHostVersion)
    expect(isRecord(devDeps) ? devDeps["@opencode/theme"] : undefined).toBe(activeHostVersion)
    expect(isRecord(devDeps) ? devDeps["@opentui/core"] : undefined).toBe("0.9.18")
    expect(isRecord(devDeps) ? devDeps["@opentui/solid"] : undefined).toBe("0.9.18")
    expect(isRecord(devDeps) ? devDeps["@agentclientprotocol/sdk"] : undefined).toBe("2.15.0")
    expect(isRecord(devDeps) ? devDeps["bun-types"] : undefined).toBe("1.5.0")
    expect(isRecord(devDeps) && "@babel/core" in devDeps).toBe(false)
    expect(isRecord(devDeps) && "@babel/preset-typescript" in devDeps).toBe(false)
    expect(isRecord(devDeps) && "babel-preset-solid" in devDeps).toBe(false)
    const overrides = pkg["overrides"]
    const themeOverride = isRecord(overrides) ? overrides["@opencode/theme"] : undefined
    expect(isRecord(themeOverride) ? themeOverride["@opentui/core"] : undefined).toBe("0.9.18")

    expect(readdirSync(join(ROOT, "gui")).sort()).toEqual(["init.ts", "plugin.toml", "tsconfig.json"])
    expect(existsSync(join(ROOT, "src", "gui.tsx"))).toBe(false)
    expect(existsSync(join(ROOT, "src", "gui"))).toBe(false)
    const buildSource = readFileSync(join(ROOT, "scripts", "build-npm.ts"), "utf8")
    expect(buildSource).not.toContain("buildGuiBundle")
    expect(buildSource).not.toContain("gui-experimental.cjs")
    expect(buildSource).not.toContain("@babel/core")
    expect(readFileSync(join(ROOT, "package.json"), "utf8")).not.toContain("gui-experimental.cjs")

    const guiConfig = readFileSync(join(ROOT, "gui", "tsconfig.json"), "utf8")
    expect(guiConfig).toContain('"strict": true')
    expect(guiConfig).toContain("opencode.d.ts")
    expect(guiConfig).toContain("./init.ts")
  })

  test("gui/init.ts stays under 500 LOC with zero forbidden imports or non-const casts", () => {
    const source = readFileSync(join(ROOT, "gui", "init.ts"), "utf8")
    expect(source.trimEnd().split("\n").length).toBeLessThan(500)
    expect(source).not.toMatch(/(?:from\s+|require\s*\(\s*)["'](?:node:|effect(?:\/|$)|zod(?:\/|$)|[^"']*\/(?:delegation|opencode)(?:\/|$))/)
    expect(source).not.toMatch(/["'](?:node:|effect(?:\/|$)|zod(?:\/|$))/)
    expect(source).not.toMatch(/\bas\s+(?!const\b)/)
    expect(source).toContain('RpcAsync')
    expect(source).toContain('"hmoc-steward.providers"')
    expect(source).toContain("AddSettingsPage")
    expect(source).toContain("AddCommand")
    expect(source).toContain('slash: { name: "acp-harnesses" }')
  })

  test("public baseline artifacts align to active OpenCode host pin / CLI pins", () => {
    const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
    expect(workflow).toContain("bun-version: 1.5.0")
    expect(workflow).not.toContain("bun-version: 1.4.5")
    const claudeDetect = readFileSync(join(ROOT, "src", "harnesses", "claude-acp", "detect.mjs"), "utf8")
    const copilotDetect = readFileSync(join(ROOT, "src", "harnesses", "github-copilot", "detect.mjs"), "utf8")
    const copilotProfileSrc = readFileSync(join(ROOT, "src", "harnesses", "github-copilot", "profile.ts"), "utf8")
    expect(claudeDetect).toContain('const CLAUDE_ACP_VERSION = "0.118.1"')
    expect(copilotDetect).toContain('const COPILOT_CLI_VERSION = "1.0.129"')
    expect(copilotProfileSrc).toContain("@github/copilot-language-server@1.582.0")
    const descriptors = readFileSync(join(ROOT, "src", "harness-descriptors.mjs"), "utf8")
    expect(descriptors).toContain('"claude-acp": "0.118.1"')
    expect(descriptors).toContain('"github-copilot": "1.0.129"')
  })

  test.skipIf(!IS_PRIVATE_CHECKOUT)("private baseline, release workflows, and stack-* bundles align to active OpenCode host pin / OpenTUI 0.9.18 / Bun 1.5.0", () => {
    const activeHostVersion = classifyOpenCodeHostVersion("2.1.4").testedBaseline
    const baseline = readJsonRecord("scripts/development-baseline.json")
    const host = baseline["host"]
    expect(isRecord(host) ? host["version"] : undefined).toBe(activeHostVersion)
    const source = isRecord(host) ? host["source"] : undefined
    expect(isRecord(source) ? source["tag"] : undefined).toBe(`v${activeHostVersion}`)
    expect(isRecord(source) ? source["commit"] : undefined).toMatch(/^[a-f0-9]{40}$/)
    const artifacts = baseline["artifacts"]
    const opencode = isRecord(artifacts) ? artifacts["opencode"] : undefined
    expect(isRecord(opencode) ? opencode["version"] : undefined).toBe(activeHostVersion)
    expect(isRecord(opencode) ? opencode["sha256"] : undefined).toMatch(/^[a-f0-9]{64}$/)
    const agy = isRecord(artifacts) ? artifacts["agy"] : undefined
    expect(isRecord(agy) ? agy["version"] : undefined).toMatch(/^\d+\.\d+\.\d+/)
    expect(isRecord(agy) ? agy["sha256"] : undefined).toMatch(/^[a-f0-9]{64}$/)
    const deps = baseline["dependencies"]
    expect(isRecord(deps) ? deps["@opencode/plugin"] : undefined).toBe(activeHostVersion)
    expect(isRecord(deps) ? deps["@opencode/client"] : undefined).toBe(activeHostVersion)
    expect(isRecord(deps) ? deps["@opencode/theme"] : undefined).toBe(activeHostVersion)
    expect(isRecord(deps) ? deps["@opentui/solid"] : undefined).toBe("0.9.18")
    expect(isRecord(deps) ? deps["bun-types"] : undefined).toBe("1.5.0")

    for (const workflow of ["ci.yml", "nightly-upstream-alignment.yml"]) {
      const text = readFileSync(join(ROOT, ".github", "workflows", workflow), "utf8")
      expect(text).toContain("bun-version: 1.5.0")
      expect(text).not.toContain("bun-version: 1.4.5")
    }
    const bundles: ReadonlyArray<readonly [string, string]> = [
      ["stack-opencode", `version:${activeHostVersion}`],
      ["stack-opentui", "version:0.9.18"],
      ["stack-bun", "version:1.5.0"],
      ["stack-zod", "version:4.6.7"],
      ["stack-typescript", "version:5.9.3"],
    ]
    for (const [name, pin] of bundles) {
      const text = readFileSync(join(ROOT, ".agents", "skills", name, "SKILL.md"), "utf8")
      expect(text).toContain(`\`${pin}\``)
    }
  })

  test("Psychoscript GUI registers SettingsPage and /acp-harnesses command and drives every provider RPC operation", async () => {
    const opened: string[] = []
    const gui = mountPsychoscriptGui({ rpc: createRpc(), layout: { OpenSettings: (pageId) => { opened.push(pageId) } } })
    expect(gui.page["id"]).toBe("steward-acp-harnesses")
    expect(gui.page["title"]).toBe("ACP Harnesses")
    expect(gui.command["id"]).toBe("acp-harnesses")
    expect(isRecord(gui.command["slash"]) ? gui.command["slash"]["name"] : undefined).toBe("acp-harnesses")
    const runCommand = gui.command["run"]
    expect(typeof runCommand).toBe("function")
    if (typeof runCommand === "function") Reflect.apply(runCommand, undefined, [])
    expect(opened).toEqual(["steward-acp-harnesses"])
    expect(gui.openedSettings).toEqual(["steward-acp-harnesses"])

    gui.render("antigravity")
    await gui.flush()
    let root = gui.render("antigravity")
    expect(nodeText(root)).toContain("test-host")
    expect(nodeText(root)).toContain("Antigravity")
    expect(hasCall(gui, "providers.list")).toBe(true)
    expect(hasCall(gui, "providers.permissions.listDenies")).toBe(true)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Sign out")).toBeUndefined()
    expect(nodeText(root)).toContain("Managed via OpenCode /connect")
    for (const entryId of ["steward-acp-harnesses", "steward-acp-harnesses-runtime", "steward-acp-harnesses-env"]) {
      expect(findNode(root, (node) => node.type === "settingsRow" && node.props["id"] === entryId)).toBeDefined()
    }
    for (const entryId of ["steward-acp-harnesses", "steward-acp-harnesses-runtime", "steward-acp-harnesses-env"]) {
      const targeted = gui.render(entryId)
      const row = findNode(targeted, (node) => node.type === "settingsRow" && node.props["id"] === entryId)
      expect(row).toBeDefined()
      expect(nodeText(row!)).toContain("Focused section")
      expect(nodeText(targeted)).toContain("Accounts (2)")
    }
    expect(nodeText(gui.render(undefined))).not.toContain("Focused section")

    await gui.toggleSwitch(root, "Enable harness", false)
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.setEnabled",
      input: { scope: { kind: "global" }, harnessId: "antigravity", enabled: false },
    })

    root = gui.render("antigravity")
    gui.setField(root, "Binary path", "/opt/agy")
    await gui.press(root, "Save binary path")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.setBinaryPath",
      input: { scope: { kind: "global" }, harnessId: "antigravity", binaryPath: "/opt/agy" },
    })
    root = gui.render("antigravity")
    await gui.press(root, "Clear binary path")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.setBinaryPath",
      input: { scope: { kind: "global" }, harnessId: "antigravity", binaryPath: null },
    })

    root = gui.render("antigravity")
    await gui.changeSelect(root, "Bridge mode", "disabled")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.setBridgeMode",
      input: { scope: { kind: "global" }, harnessId: "antigravity", bridge: false },
    })
    root = gui.render("antigravity")
    await gui.press(root, "Check updates")
    await gui.flush()
    expect(hasCall(gui, "providers.checkUpdates")).toBe(true)
    root = gui.render("antigravity")
    await gui.press(root, "Update")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.update",
      input: { harnessId: "antigravity" },
    })
    root = gui.render("antigravity")
    await gui.press(root, "From source")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.update",
      input: { harnessId: "antigravity", fromSource: true },
    })

    root = gui.render("antigravity")
    await gui.press(root, "Devin")
    await gui.flush()
    root = gui.render(undefined)
    await gui.changeSelect(root, "Runtime variant", "language-server")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.setRuntimeVariant",
      input: { scope: { kind: "global" }, harnessId: "devin", runtimeVariant: "language-server" },
    })

    await gui.press(root, "Antigravity")
    await gui.flush()
    root = gui.render(undefined)
    gui.setField(root, "Variable name", "API_KEY")
    gui.setField(root, "Variable value", testToken("super-", "secret-", "value"))
    await gui.toggleSwitch(root, "Toggle secret storage", true)
    await gui.press(root, "Add variable")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.env.set",
      input: { scope: { kind: "global" }, envScope: { kind: "harness", harnessId: "antigravity" }, key: "API_KEY", value: testToken("super-", "secret-", "value"), isSecret: true },
    })
    root = gui.render(undefined)
    expect(nodeText(root)).not.toContain(testToken("super-", "secret-", "value"))
    await gui.press(root, "Remove AGY_TOKEN")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.env.remove",
      input: { scope: { kind: "global" }, envScope: { kind: "harness", harnessId: "antigravity" }, key: "AGY_TOKEN" },
    })

    root = gui.render(undefined)
    await gui.press(root, "Add / Reconnect")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.auth.start",
      input: { harnessId: "antigravity", methodId: "oauth-personal", isolatedProfile: true },
    })
    root = gui.render(undefined)
    expect(nodeText(root)).toContain("Enter the verification code")
    expect(nodeText(root)).toContain("https://example.test/auth")
    gui.setField(root, "Authorization code", "123456")
    await gui.press(root, "Complete sign-in")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.auth.complete",
      input: { harnessId: "antigravity", attemptId: "att_pending", codeOrRedirect: "123456" },
    })
    root = gui.render(undefined)
    await gui.press(root, "Add / Reconnect")
    await gui.flush()
    root = gui.render(undefined)
    await gui.press(root, "Cancel sign-in")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.auth.cancel",
      input: { harnessId: "antigravity", attemptId: "att_pending" },
    })
    root = gui.render(undefined)
    await gui.changeSelect(root, "Sign-in method", "api-key")
    root = gui.render(undefined)
    gui.setField(root, "API key", testToken("sk-", "test-", "key"))
    await gui.press(root, "Sign in with API key")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.auth.start",
      input: { harnessId: "antigravity", methodId: "api-key", apiKey: testToken("sk-", "test-", "key"), isolatedProfile: true },
    })

    root = gui.render(undefined)
    await gui.changeSelect(root, "Active account", "acc_local")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.auth.switchAccount",
      input: { harnessId: "antigravity", accountId: "acc_local" },
    })
    root = gui.render(undefined)
    await gui.press(root, "Rename bob@local.example")
    root = gui.render(undefined)
    gui.setField(root, "Account label", "Bob Renamed")
    await gui.press(root, "Save name")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.auth.renameAccount",
      input: { harnessId: "antigravity", accountId: "acc_local", label: "Bob Renamed" },
    })
    root = gui.render(undefined)
    await gui.press(root, "Sign out bob@local.example")
    await gui.flush()
    expect(hasCall(gui, "providers.auth.logout")).toBe(false)
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Confirm sign out")).toBeDefined()
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Cancel")).toBeDefined()
    await gui.press(root, "Cancel")
    await gui.flush()
    expect(hasCall(gui, "providers.auth.logout")).toBe(false)
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Sign out bob@local.example")).toBeDefined()
    await gui.press(root, "Sign out bob@local.example")
    await gui.flush()
    root = gui.render(undefined)
    await gui.press(root, "Confirm sign out")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.auth.logout",
      input: { harnessId: "antigravity", accountId: "acc_local" },
    })
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Sign out bob@local.example")).toBeDefined()

    root = gui.render(undefined)
    await gui.press(root, "Clear deny d_a")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.permissions.clearDeny",
      input: { id: "d_a" },
    })
    root = gui.render(undefined)
    await gui.press(root, "Clear all denies")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.permissions.clearAllDenies",
      input: { scope: { kind: "global" }, harnessId: "antigravity" },
    })
    root = gui.render(undefined)
    gui.setField(root, "Registry agent id or command", "custom-agent")
    gui.setField(root, "Display name", "Custom Agent")
    await gui.press(root, "Add harness")
    await gui.flush()
    expect(gui.rpcCalls).toContainEqual({
      rpcId: "hmoc-steward.providers",
      method: "providers.add",
      input: { scope: { kind: "global" }, source: "registry", agentIdOrCommand: "custom-agent", displayName: "Custom Agent" },
    })
    const deepLinked = gui.render("github-copilot-acp")
    expect(nodeText(deepLinked)).toContain("GitHub Copilot")
    expect(nodeText(deepLinked)).toContain("v1.0.129")
  })

  test("unwired capabilities fail closed and missing RPC renders a disabled graceful page", async () => {
    const gui = mountPsychoscriptGui({
      rpc: {
        "providers.list": () => ({
          hostLabel: "unwired",
          lastCheckedAt: null,
          providers: providersFixture().map((provider) => ({
            ...provider,
            canApplyUpdate: true,
            canUpdateFromSource: true,
          })),
          capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
        }),
        "providers.permissions.listDenies": () => ({ denies: [] }),
        "providers.checkUpdates": () => ({ checkedAt: "2026-12-21T00:00:00Z", updates: {} }),
      },
    })
    gui.render("claude-acp")
    await gui.flush()
    const root = gui.render("claude-acp")
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Add harness")).toBeUndefined()
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Update")).toBeUndefined()
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "From source")).toBeUndefined()
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Check updates")).toBeDefined()

    const missingRpc = mountPsychoscriptGui({ withServer: false })
    const unavailableRoot = missingRpc.render()
    expect(nodeText(unavailableRoot)).toContain("ACP harness RPC is unavailable")
    const refreshButton = findNode(unavailableRoot, (node) => node.type === "button" && node.props["text"] === "Refresh")
    expect(refreshButton?.props["disabled"]).toBe(true)
    await missingRpc.press(unavailableRoot, "Refresh")
    expect(missingRpc.rpcCalls).toEqual([])

    const failing = mountPsychoscriptGui({
      rpc: {
        "providers.list": () => {
          throw new Error("providers.list exploded")
        },
        "providers.permissions.listDenies": () => ({ denies: [] }),
      },
    })
    failing.render()
    await failing.flush()
    expect(nodeText(failing.render())).toContain("Error: providers.list exploded")
  })

  test("From source fails closed unless both capabilities and provider declare it", async () => {
    const base = providersFixture()[0]!
    const variant = (harnessId: string, displayName: string, canUpdateFromSource?: boolean): Record<string, unknown> => {
      const provider: Record<string, unknown> = { ...base, harnessId, providerId: harnessId, displayName, accounts: [], env: [] }
      delete provider["canUpdateFromSource"]
      if (canUpdateFromSource !== undefined) provider["canUpdateFromSource"] = canUpdateFromSource
      return provider
    }
    const providers = [
      variant("allowed", "Allowed Source", true),
      variant("denied", "Denied Source", false),
      variant("absent", "Absent Source"),
    ]
    const hasFromSource = (root: GuiNode): boolean =>
      findNode(root, (node) => node.type === "button" && node.props["text"] === "From source") !== undefined
    const gui = mountPsychoscriptGui({
      rpc: {
        "providers.list": () => ({
          hostLabel: "source-host",
          lastCheckedAt: null,
          providers,
          capabilities: { canAddHarness: true, canApplyUpdate: true, canUpdateFromSource: true },
        }),
        "providers.permissions.listDenies": () => ({ denies: [] }),
      },
    })
    gui.render("allowed")
    await gui.flush()
    expect(hasFromSource(gui.render(undefined))).toBe(true)
    await gui.press(gui.render(undefined), "Denied Source")
    await gui.flush()
    expect(hasFromSource(gui.render(undefined))).toBe(false)
    await gui.press(gui.render(undefined), "Absent Source")
    await gui.flush()
    expect(hasFromSource(gui.render(undefined))).toBe(false)

    const capsOff = mountPsychoscriptGui({
      rpc: {
        "providers.list": () => ({
          hostLabel: "source-host",
          lastCheckedAt: null,
          providers: [variant("allowed", "Allowed Source", true)],
          capabilities: { canAddHarness: true, canApplyUpdate: true, canUpdateFromSource: false },
        }),
        "providers.permissions.listDenies": () => ({ denies: [] }),
      },
    })
    capsOff.render("allowed")
    await capsOff.flush()
    expect(hasFromSource(capsOff.render(undefined))).toBe(false)
  })

  test("env draft resets on scope and provider switches so stale secrets cannot move scopes", async () => {
    const gui = mountPsychoscriptGui({
      rpc: createRpc(),
      routed: { directory: "/tmp/scope-a" },
      sessions: [{ directory: "/tmp/scope-b" }],
    })
    gui.render("antigravity")
    await gui.flush()
    let root = gui.render(undefined)
    gui.setField(root, "Variable name", "STALE_KEY")
    gui.setField(root, "Variable value", "stale-secret")
    await gui.toggleSwitch(root, "Toggle secret storage", true)
    root = gui.render(undefined)
    expect(fieldText(root, "Variable name")).toBe("STALE_KEY")
    expect(fieldText(root, "Variable value")).toBe("stale-secret")
    expect(switchChecked(root, "Toggle secret storage")).toBe(true)

    await gui.changeSelect(root, "Project scope", "/tmp/scope-b")
    await gui.flush()
    root = gui.render(undefined)
    expect(fieldText(root, "Variable name")).toBe("")
    expect(fieldText(root, "Variable value")).toBe("")
    expect(switchChecked(root, "Toggle secret storage")).toBe(false)
    expect(findNode(root, (node) => node.type === "select" && node.props["label"] === "Variable scope")?.props["value"]).toBe("harness")

    await gui.press(root, "Add variable")
    await gui.flush()
    expect(hasCall(gui, "providers.env.set")).toBe(false)
    expect(nodeText(gui.render(undefined))).toContain("Error: Variable name is required.")

    root = gui.render(undefined)
    gui.setField(root, "Variable name", "SECOND_KEY")
    gui.setField(root, "Variable value", "second-secret")
    await gui.toggleSwitch(root, "Toggle secret storage", true)
    await gui.press(gui.render(undefined), "Devin")
    await gui.flush()
    root = gui.render(undefined)
    expect(fieldText(root, "Variable name")).toBe("")
    expect(fieldText(root, "Variable value")).toBe("")
    expect(switchChecked(root, "Toggle secret storage")).toBe(false)
  })

  test("sign-out confirmation clears on scope or provider change without emitting logout", async () => {
    const gui = mountPsychoscriptGui({
      rpc: createRpc(),
      routed: { directory: "/tmp/scope-a" },
      sessions: [{ directory: "/tmp/scope-b" }],
    })
    gui.render("antigravity")
    await gui.flush()
    let root = gui.render(undefined)
    await gui.press(root, "Sign out bob@local.example")
    await gui.flush()
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Confirm sign out")).toBeDefined()
    await gui.press(root, "Devin")
    await gui.flush()
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Confirm sign out")).toBeUndefined()
    await gui.press(root, "Antigravity")
    await gui.flush()
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Sign out bob@local.example")).toBeDefined()
    await gui.press(root, "Sign out bob@local.example")
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Confirm sign out")).toBeDefined()
    await gui.changeSelect(root, "Project scope", "/tmp/scope-b")
    await gui.flush()
    root = gui.render(undefined)
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Confirm sign out")).toBeUndefined()
    expect(hasCall(gui, "providers.auth.logout")).toBe(false)
  })

  test("refresh disables while loading and ignores stale out-of-order responses", async () => {
    const pending: Array<{ readonly scope: string; readonly resolve: (value: unknown) => void }> = []
    const listed = (hostLabel: string, displayName: string) => ({
      hostLabel,
      lastCheckedAt: null,
      providers: [{ ...providersFixture()[0]!, displayName }],
      capabilities: { canAddHarness: true, canApplyUpdate: true, canUpdateFromSource: true },
    })
    const gui = mountPsychoscriptGui({
      routed: { directory: "/tmp/scope-b" },
      sessions: [{ directory: "/tmp/scope-b" }],
      rpc: {
        "providers.list": (input: unknown) =>
          new Promise((resolve) => {
            const scope = isRecord(input) && isRecord(input["scope"]) ? input["scope"] : {}
            pending.push({ scope: scope["kind"] === "project" ? String(scope["directory"]) : "global", resolve })
          }),
        "providers.permissions.listDenies": () => ({ denies: [] }),
      },
    })
    gui.render()
    await Promise.resolve()
    await Promise.resolve()
    expect(pending).toHaveLength(1)
    expect(pending[0]!.scope).toBe("global")
    const loadingRoot = gui.render()
    const refreshButton = findNode(loadingRoot, (node) => node.type === "button" && node.props["text"] === "Refresh")
    expect(refreshButton?.props["disabled"]).toBe(true)

    const changePromise = gui.changeSelect(loadingRoot, "Project scope", "/tmp/scope-b")
    expect(pending).toHaveLength(2)
    expect(pending[1]!.scope).toBe("/tmp/scope-b")
    pending[1]!.resolve(listed("fresh-project-host", "Fresh Project Provider"))
    await changePromise
    await gui.flush()
    pending[0]!.resolve(listed("stale-global-host", "Stale Global Provider"))
    await gui.flush()
    const root = gui.render()
    expect(nodeText(root)).toContain("fresh-project-host")
    expect(nodeText(root)).toContain("Fresh Project Provider")
    expect(nodeText(root)).not.toContain("stale-global-host")
    expect(nodeText(root)).not.toContain("Stale Global Provider")
    expect(findNode(root, (node) => node.type === "button" && node.props["text"] === "Refresh")?.props["disabled"]).toBe(false)
  })

  test("declarative-only binary displays opencode.json provenance instead of not installed / no binary detected", async () => {
    const gui = mountPsychoscriptGui({
      rpc: {
        "providers.list": () => ({
          hostLabel: "decl-host",
          lastCheckedAt: null,
          providers: [
            {
              harnessId: "devin",
              providerId: "devin",
              displayName: "Devin",
              enabled: true,
              version: null,
              binaryPath: null,
              declarativeBinaryPath: "/opt/declarative/devin",
              detectedBinaryPath: null,
              bridgeMode: true,
              configSources: {
                enabled: "default",
                binaryPath: "declarative",
                bridgeMode: "default",
                runtimeVariant: "default",
              },
              authKind: "oauth-browser",
              authStatus: "unknown",
              accounts: [],
              env: [],
              updateState: { status: "idle" },
            },
            {
              harnessId: "cursor",
              providerId: "cursor",
              displayName: "Cursor",
              enabled: true,
              version: null,
              binaryPath: null,
              detectedBinaryPath: null,
              bridgeMode: true,
              authKind: "external",
              authStatus: "unknown",
              accounts: [],
              env: [],
              updateState: { status: "idle" },
            },
          ],
          capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
        }),
        "providers.permissions.listDenies": () => ({ denies: [] }),
      },
    })
    gui.render("devin")
    await gui.flush()
    const declText = nodeText(gui.render("devin"))
    expect(declText).toContain("opencode.json (/opt/declarative/devin)")
    expect(declText).not.toContain("not installed")
    expect(declText).not.toContain("No binary detected on PATH.")

    await gui.press(gui.render(undefined), "Cursor")
    await gui.flush()
    const missingText = nodeText(gui.render(undefined))
    expect(missingText).toContain("not installed")
    expect(missingText).toContain("No binary detected on PATH.")
  })

  test("L4 + WF-NPT-08: GUI renders discovery, acpBinarySource, billingMode, signInGuidance, and RPC authMethodOptions (with fallback)", async () => {
    const gui = mountPsychoscriptGui({
      rpc: {
        "providers.list": () => ({
          hostLabel: "parity-host",
          lastCheckedAt: null,
          providers: [
            {
              harnessId: "antigravity",
              providerId: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              version: "1.6.1",
              binaryPath: null,
              declarativeBinaryPath: "/opt/agy/bin/agy",
              detectedBinaryPath: null,
              acpBinarySource: "managed",
              bridgeMode: "same-provider",
              configSources: { enabled: "default", binaryPath: "declarative", bridgeMode: "default", runtimeVariant: "default" },
              authKind: "oauth-personal",
              authStatus: "signed-in",
              billingMode: "subscription-oauth",
              signInGuidance: "Use Google account via OpenCode /connect or Steward isolated OAuth.",
              authMethodOptions: [
                { value: "oauth-personal", label: "Google account (Personal or Enterprise)" },
                { value: "api-key", label: "API key" },
                { value: "external", label: "Manual / External CLI" },
              ],
              discovery: {
                outcome: "observed",
                attemptedAt: "2026-12-20T00:00:00Z",
                observedAt: "2026-12-20T00:00:01Z",
                detail: "3 models cataloged",
              },
              accounts: [],
              env: [],
              updateState: { status: "idle" },
            },
            {
              harnessId: "legacy-server-provider",
              providerId: "legacy-server-provider",
              displayName: "Legacy Server",
              enabled: true,
              version: null,
              binaryPath: null,
              detectedBinaryPath: null,
              bridgeMode: true,
              authKind: "external",
              authStatus: "unknown",
              billingMode: "plan-token",
              accounts: [],
              env: [],
              updateState: { status: "idle" },
            },
            {
              harnessId: "claude-acp",
              providerId: "claude-acp",
              displayName: "Claude Agent ACP",
              enabled: true,
              version: "0.118.1",
              binaryPath: null,
              detectedBinaryPath: "/opt/bin/claude-agent-acp",
              bridgeMode: true,
              authKind: "api-key",
              authStatus: "signed-in",
              billingMode: "api-key",
              accounts: [],
              env: [],
              updateState: { status: "idle" },
            },
          ],
          capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
        }),
        "providers.permissions.listDenies": () => ({ denies: [] }),
      },
    })
    gui.render("antigravity")
    await gui.flush()
    const agyRoot = gui.render("antigravity")
    const agyText = nodeText(agyRoot)
    expect(agyText).toContain("Use Google account via OpenCode /connect or Steward isolated OAuth.")
    expect(agyText).toContain("Subscription OAuth")
    expect(agyText).toContain("managed")
    expect(agyText).toContain("Discovery: observed — 3 models cataloged")

    const signInSelect = findNode(agyRoot, (node) => node.type === "select" && node.props["label"] === "Sign-in method")
    expect(signInSelect).toBeDefined()
    expect(signInSelect?.props["options"]).toEqual([
      { value: "oauth-personal", label: "Google account (Personal or Enterprise)" },
      { value: "api-key", label: "API key" },
      { value: "external", label: "Manual / External CLI" },
    ])

    await gui.press(agyRoot, "Legacy Server")
    await gui.flush()
    const legacyRoot = gui.render(undefined)
    expect(nodeText(legacyRoot)).toContain("billing: Plan token")
    const fallbackSelect = findNode(legacyRoot, (node) => node.type === "select" && node.props["label"] === "Sign-in method")
    expect(Array.isArray(fallbackSelect?.props["options"]) ? fallbackSelect.props["options"].length : 0).toBe(5)

    await gui.press(legacyRoot, "Claude Agent ACP")
    await gui.flush()
    expect(nodeText(gui.render(undefined))).toContain("billing: API key (pay-per-token)")
  })

  test("L4 pre-2.6.0 Desktop host without AddSettingsPage still registers /acp-harnesses command with graceful guidance", () => {
    const source = readFileSync(join(ROOT, "gui", "init.ts"), "utf8")
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
    const mod: { exports: unknown } = { exports: {} }
    const mockRequire = (id: string): unknown => {
      if (id === "@opencode/plugin") return { defineWindow: (setup: unknown) => ({ setup }) }
      if (id === "@opencode/ui") return {}
      throw new Error(`unexpected require: ${id}`)
    }
    const dir = mkdtempSync(join(tmpdir(), "pre260-gui-"))
    const file = join(dir, "load.cjs")
    try {
      writeFileSync(file, `module.exports = function(require, module, exports) {\n${js}\n};\n`, "utf8")
      const loader = createRequire(file)
      const run: unknown = loader(file)
      delete loader.cache[loader.resolve(file)]
      if (typeof run !== "function") throw new Error("loader not callable")
      Reflect.apply(run, undefined, [mockRequire, mod, mod.exports])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const setup = isRecord(mod.exports) ? mod.exports["setup"] : undefined
    expect(typeof setup).toBe("function")
    const commands: Array<Record<string, unknown>> = []
    const infoToasts: string[] = []
    const pre260Ctx = {
      GetService: (name: string) =>
        name === "Toast"
          ? { Info: (_title: string, description?: string) => { infoToasts.push(description ?? "") } }
          : undefined,
      AddCommand: (spec: unknown) => {
        if (isRecord(spec)) commands.push(spec)
        return { Withdraw: () => {}, Refresh: () => {} }
      },
    }
    if (typeof setup === "function") Reflect.apply(setup, undefined, [pre260Ctx])
    expect(commands).toHaveLength(1)
    expect(commands[0]?.["id"]).toBe("acp-harnesses")
    const runCommand = commands[0]?.["run"]
    expect(typeof runCommand).toBe("function")
    if (typeof runCommand === "function") Reflect.apply(runCommand, undefined, [])
    expect(infoToasts).toHaveLength(1)
    expect(infoToasts[0]).toContain("/acp-harnesses")
  })

})
