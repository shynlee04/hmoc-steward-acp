import { afterEach, describe, expect, test } from "bun:test"
import { testRender, useRenderer } from "@opentui/solid"
import type { ProviderSummaryView } from "../src/protocol/provider-rpc"
import { authStatusLabel, formatBillingModeLabel } from "../src/protocol/provider-ui-format"
import tuiPlugin from "../tui"
import { createTestContext } from "./support/context"
import { tick, untilFrame } from "./support/drive"

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

describe("Track 1 L4 + WF-NPT-08 UI/TUI format and detail parity", () => {
  test("authStatusLabel treats declarativeBinaryPath as configured and never renders CLI not installed", () => {
    const declarativeOnly: Pick<ProviderSummaryView, "authStatus" | "accounts" | "binaryPath" | "declarativeBinaryPath" | "detectedBinaryPath"> = {
      authStatus: "unknown",
      accounts: [],
      binaryPath: null,
      declarativeBinaryPath: "/opt/declarative/devin",
      detectedBinaryPath: null,
    }
    expect(authStatusLabel(declarativeOnly, "compact")).toBe("Status unknown")
    expect(authStatusLabel(declarativeOnly, "detailed")).toBe("Sign-in status unknown")

    const trulyMissing: Pick<ProviderSummaryView, "authStatus" | "accounts" | "binaryPath" | "declarativeBinaryPath" | "detectedBinaryPath"> = {
      authStatus: "unknown",
      accounts: [],
      binaryPath: null,
      declarativeBinaryPath: null,
      detectedBinaryPath: null,
    }
    expect(authStatusLabel(trulyMissing, "compact")).toBe("CLI not installed")
  })

  test("formatBillingModeLabel formats all billing modes consistently", () => {
    expect(formatBillingModeLabel("subscription-oauth")).toBe("Subscription OAuth")
    expect(formatBillingModeLabel("api-key")).toBe("API key (pay-per-token)")
    expect(formatBillingModeLabel("plan-token")).toBe("Plan token")
    expect(formatBillingModeLabel("cli-session")).toBe("CLI session")
    expect(formatBillingModeLabel("unknown")).toBe("Unknown")
  })

  test("ProvidersDetailPane renders billingMode, signInGuidance, and acpBinarySource while preserving denies visibility", async () => {
    const provider: ProviderSummaryView = {
      harnessId: "antigravity",
      providerId: "antigravity",
      displayName: "Antigravity",
      version: "1.6.1",
      enabled: true,
      binaryPath: null,
      declarativeBinaryPath: "/opt/agy/bin/agy",
      detectedBinaryPath: null,
      acpBinarySource: "managed",
      bridgeMode: "same-provider",
      configSources: {
        enabled: "default",
        binaryPath: "declarative",
        bridgeMode: "default",
        runtimeVariant: "default",
      },
      authKind: "oauth-personal",
      authStatus: "signed-in",
      billingMode: "subscription-oauth",
      signInGuidance: "Sign in with Google OAuth via /connect or isolated Steward profile.",
      authMethodOptions: [
        { value: "oauth-personal", label: "Google OAuth Custom" },
        { value: "api-key", label: "API key" },
        { value: "external", label: "External CLI" },
      ],
      accounts: [
        {
          accountId: "acct_1",
          label: "Work Google",
          active: true,
          recordedAt: "2026-12-20T00:00:00Z",
          ownership: "steward-local",
        },
      ],
      env: [],
      updateState: { status: "idle" },
      source: "builtin",
    }

    const mockRpc = {
      "providers.list": async () => ({
        hostLabel: "tui-parity-host",
        lastCheckedAt: null,
        providers: [provider],
        capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
      }),
      "providers.permissions.listDenies": async () => ({
        denies: [
          {
            id: "d_1",
            harnessId: "antigravity",
            projectRoot: "/tmp/tui-parity",
            accountId: "default",
            action: "bash",
            resource: "rm -rf /tmp/danger",
            createdAt: "2026-12-20T00:00:00Z",
            updatedAt: "2026-12-20T00:00:00Z",
          },
        ],
      }),
      events: { on: () => () => {} },
    }

    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-parity", { client: { rpc: () => mockRpc } })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })
    await tick(rendered)
    await tuiPlugin.setup(ctxHost!.context)
    ctxHost!.dispatch("steward.acp.harnesses")

    const output = await untilFrame(rendered, (f) => f.includes("Antigravity") && f.includes("rm -rf /tmp/danger"))
    expect(output).toContain("Subscription OAuth")
    expect(output).toContain("Sign in with Google OAuth via /connect or isolated Steward profile.")
    expect(output).toContain("[managed]")
    expect(output).toContain("rm -rf /tmp/danger")
  })

  test("Pass-1 R2: TUI /acp-harnesses auth menu and saveApiKey prompt honor authMethodOptions api-key labels for Copilot and pay-per-token harnesses", async () => {
    const copilotProvider: ProviderSummaryView = {
      harnessId: "github-copilot",
      providerId: "github-copilot-acp",
      displayName: "GitHub Copilot",
      version: "1.0.129",
      enabled: true,
      binaryPath: null,
      detectedBinaryPath: "/opt/bin/copilot",
      acpBinarySource: "path",
      bridgeMode: true,
      authKind: "oauth-browser",
      authStatus: "signed-out",
      billingMode: "unknown",
      authMethodOptions: [
        { value: "oauth", label: "GitHub account (OAuth)" },
        { value: "api-key", label: "GitHub token" },
        { value: "external", label: "Existing CLI session" },
      ],
      accounts: [],
      env: [],
      updateState: { status: "idle" },
      source: "builtin",
    }
    const claudeProvider: ProviderSummaryView = {
      harnessId: "claude-acp",
      providerId: "claude-acp",
      displayName: "Claude Agent ACP",
      version: "0.118.1",
      enabled: true,
      binaryPath: null,
      detectedBinaryPath: "/opt/bin/claude-agent-acp",
      acpBinarySource: "path",
      bridgeMode: true,
      authKind: "oauth-browser",
      authStatus: "signed-out",
      billingMode: "unknown",
      authMethodOptions: [
        { value: "oauth", label: "Claude account (CLI login)" },
        { value: "api-key", label: "Anthropic API key (pay-per-token)" },
        { value: "external", label: "Existing CLI session" },
      ],
      accounts: [],
      env: [],
      updateState: { status: "idle" },
      source: "builtin",
    }

    const promptTitles: string[] = []
    const authStartCalls: Array<Record<string, unknown>> = []
    const mockRpc = {
      "providers.list": async () => ({
        hostLabel: "tui-auth-label-host",
        lastCheckedAt: null,
        providers: [copilotProvider, claudeProvider],
        capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
      }),
      "providers.auth.start": async (input: Record<string, unknown>) => {
        authStartCalls.push(input)
        return { attemptId: "att_key_1", harnessId: String(input["harnessId"] ?? ""), mode: "key" as const, status: "signed-in" as const }
      },
      "providers.permissions.listDenies": async () => ({ denies: [] }),
      events: { on: () => () => {} },
    }

    const promptQueue = ["Copilot Token Slot", "example-token-value", "Claude Pay Key", "example-key-value"]
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-auth-labels", {
          client: { rpc: () => mockRpc },
          promptAnswer: ({ title }) => {
            promptTitles.push(title)
            return promptQueue.shift() ?? ""
          },
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })

    const answered = new Set<object>()
    const pickSelect = async (needle: string) => {
      for (let i = 0; i < 40; i += 1) {
        const latest = ctxHost!.selects[ctxHost!.selects.length - 1]
        if (latest && !answered.has(latest)) {
          const idx = latest.options.findIndex((o) => o.title.includes(needle))
          if (idx >= 0) {
            answered.add(latest)
            ctxHost!.respondSelect(idx)
            await tick(rendered, 30)
            return latest
          }
        }
        await tick(rendered, 20)
      }
      const last = ctxHost!.selects[ctxHost!.selects.length - 1]
      throw new Error(`Missing select option "${needle}" in ${JSON.stringify(last?.options.map((o) => o.title) ?? [])}`)
    }

    await tick(rendered)
    await tuiPlugin.setup(ctxHost!.context)
    ctxHost!.dispatch("steward.acp.harnesses")
    await untilFrame(rendered, (f) => f.includes("Runtime · GitHub Copilot"))

    // 1. Copilot shows "GitHub token" in auth menu AND saveApiKey prompt title
    rendered.mockInput.pressKey("a")
    await tick(rendered, 20)
    const copilotMenu = await pickSelect("GitHub token")
    expect(copilotMenu.options.some((o) => o.title === "GitHub token")).toBe(true)
    expect(copilotMenu.options.some((o) => o.title.includes("Set harness API key"))).toBe(false)
    await pickSelect("Isolated per-account directory")
    await tick(rendered, 40)
    expect(promptTitles.some((t) => t === "GitHub Copilot — GitHub token")).toBe(true)
    expect(authStartCalls[0]).toMatchObject({ harnessId: "github-copilot", methodId: "api-key" })

    // 2. Pay-per-token harness shows "(pay-per-token)" in auth menu AND saveApiKey prompt title
    rendered.mockInput.pressArrow("down")
    await untilFrame(rendered, (f) => f.includes("Runtime · Claude Agent ACP"))
    rendered.mockInput.pressKey("a")
    await tick(rendered, 20)
    const claudeMenu = await pickSelect("(pay-per-token)")
    expect(claudeMenu.options.some((o) => o.title === "Anthropic API key (pay-per-token)")).toBe(true)
    await pickSelect("Isolated per-account directory")
    await tick(rendered, 40)
    expect(promptTitles.some((t) => t === "Claude Agent ACP — Anthropic API key (pay-per-token)")).toBe(true)
    expect(authStartCalls[1]).toMatchObject({ harnessId: "claude-acp", methodId: "api-key" })
  })
})
