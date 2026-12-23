import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { testRender, useRenderer } from "@opentui/solid"
import { createComponent, getOwner } from "solid-js"
import {
  authKindForHarness,
  harnessUiDescriptor,
  supportsFromSourceUi,
} from "../src/harness-ui-descriptors"
import {
  STEWARD_PROVIDER_RPC,
  type ProviderAccountView,
  type ProviderBridgeMode,
  type ProviderEnvEntryView,
  type ProviderEnvScope,
  type ProviderScope,
  type ProviderSummaryView,
  type ProvidersChangedEvent,
} from "../src/protocol/provider-rpc"
import { REGISTERED_PROFILES, supportsOpenSourceUpdate } from "../src/harness-profile"
import { accountOwnershipLabel, formatRelativeChecked } from "../src/protocol/provider-ui-format"
import { ProvidersDialog } from "../src/tui/providers-dialog"
import { createProvidersTuiState } from "../src/tui/providers-state"
import tuiPlugin from "../tui"
import { createTestContext, type Layer } from "./support/context"
import { frame, tick, untilFrame } from "./support/drive"

const ROOT = join(import.meta.dir, "..")

const sampleProviders = (): ProviderSummaryView[] => [
  {
    harnessId: "antigravity",
    providerId: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    version: "1.4.0",
    binaryPath: "/usr/local/bin/agy",
    detectedBinaryPath: "/usr/local/bin/agy",
    bridgeMode: true,
    authKind: "oauth-personal",
    authStatus: "signed-in",
    accounts: [
      { accountId: "acc_1", label: "alice@example.com", active: true, recordedAt: "2026-12-04T00:00:00Z", ownership: "steward-local" },
      { accountId: "acc_2", label: "bob@example.com", active: false, recordedAt: "2026-12-04T00:00:00Z", ownership: "steward-local" },
    ],
    env: [
      {
        key: "AGY_TOKEN",
        scope: { kind: "harness", harnessId: "antigravity" },
        value: null,
        isSecret: true,
        hasValue: true,
        updatedAt: "2026-12-04T00:00:00Z",
      },
    ],
    updateState: { status: "idle" },
  },
  {
    harnessId: "devin",
    providerId: "devin",
    displayName: "Devin",
    enabled: true,
    version: "0.9.0",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/devin",
    bridgeMode: "same-provider",
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "available", availableVersion: "2.1.0", lastCheckedAt: "2026-12-04T00:00:00Z" },
  },
  {
    harnessId: "github-copilot",
    providerId: "github-copilot-acp",
    displayName: "GitHub Copilot",
    enabled: true,
    version: "0.2.0",
    runtimeVariant: "cli",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/copilot",
    bridgeMode: "same-provider",
    authKind: "oauth-personal",
    authStatus: "signed-in",
    accounts: [{ accountId: "gh_1", label: "octocat", active: true, recordedAt: "2026-12-04T00:00:00Z", ownership: "steward-local" }],
    env: [],
    updateState: { status: "idle" },
  },
]

const cloneProvider = (p: ProviderSummaryView): ProviderSummaryView => ({
  ...p,
  accounts: p.accounts.map((a) => ({ ...a })),
  env: p.env.map((e) => ({ ...e })),
  updateState: { ...p.updateState },
})

const createMockStewardRpcClient = (
  providers: ProviderSummaryView[],
  rpcCalls: Array<{ readonly method: string; readonly input: unknown }>,
  changedListeners?: Set<(event: ProvidersChangedEvent) => void>,
  providersForScope?: (scope: ProviderScope | undefined) => ProviderSummaryView[],
  capabilities: { readonly canAddHarness: boolean; readonly canApplyUpdate: boolean; readonly canUpdateFromSource: boolean } = {
    canAddHarness: true,
    canApplyUpdate: true,
    canUpdateFromSource: true,
  },
) => {
  let lastCheckedAt: string | null = null
  const envScopeMatches = (a: ProviderEnvScope, b: ProviderEnvScope): boolean => {
    if (a.kind === "shared-global" && b.kind === "shared-global") return true
    if (a.kind === "harness" && b.kind === "harness") return a.harnessId === b.harnessId
    return false
  }
  const updateProvider = (harnessId: string, mutate: (p: ProviderSummaryView) => ProviderSummaryView): ProviderSummaryView => {
    const idx = providers.findIndex((p) => p.harnessId === harnessId)
    if (idx < 0) throw new Error(`Unknown provider: ${harnessId}`)
    const next = mutate(providers[idx]!)
    providers[idx] = next
    return cloneProvider(next)
  }

  return {
    "providers.list": async (input: { readonly scope?: ProviderScope }) => {
      rpcCalls.push({ method: "providers.list", input })
      const list = providersForScope ? providersForScope(input.scope) : providers
      return {
        hostLabel: "local-tui",
        lastCheckedAt,
        providers: list.map(cloneProvider),
        capabilities,
      }
    },
    "providers.setEnabled": async (input: { readonly scope: ProviderScope; readonly harnessId: string; readonly enabled: boolean }) => {
      rpcCalls.push({ method: "providers.setEnabled", input })
      return { provider: updateProvider(input.harnessId, (p) => ({ ...p, enabled: input.enabled })) }
    },
    "providers.setBinaryPath": async (input: { readonly scope: ProviderScope; readonly harnessId: string; readonly binaryPath: string | null }) => {
      rpcCalls.push({ method: "providers.setBinaryPath", input })
      return { provider: updateProvider(input.harnessId, (p) => ({ ...p, binaryPath: input.binaryPath })) }
    },
    "providers.setBridgeMode": async (input: { readonly scope: ProviderScope; readonly harnessId: string; readonly bridge: ProviderBridgeMode }) => {
      rpcCalls.push({ method: "providers.setBridgeMode", input })
      return { provider: updateProvider(input.harnessId, (p) => ({ ...p, bridgeMode: input.bridge })) }
    },
    "providers.setRuntimeVariant": async (input: {
      readonly scope: ProviderScope
      readonly harnessId: string
      readonly runtimeVariant: "cli" | "language-server"
    }) => {
      rpcCalls.push({ method: "providers.setRuntimeVariant", input })
      return { provider: updateProvider(input.harnessId, (p) => ({ ...p, runtimeVariant: input.runtimeVariant })) }
    },
    "providers.add": async (input: {
      readonly scope: ProviderScope
      readonly source: "registry"
      readonly agentIdOrCommand: string
      readonly displayName?: string
    }) => {
      rpcCalls.push({ method: "providers.add", input })
      const added: ProviderSummaryView = {
        harnessId: input.agentIdOrCommand,
        providerId: input.agentIdOrCommand,
        displayName: input.displayName ?? input.agentIdOrCommand,
        enabled: true,
        version: "1.0.0",
        binaryPath: null,
        detectedBinaryPath: null,
        bridgeMode: "same-provider",
        authKind: "external",
        authStatus: "external",
        accounts: [],
        env: [],
        updateState: { status: "idle" },
      }
      providers.push(added)
      return { provider: cloneProvider(added) }
    },
    "providers.checkUpdates": async (input: { readonly harnessId?: string }) => {
      rpcCalls.push({ method: "providers.checkUpdates", input })
      lastCheckedAt = "2026-12-04T01:00:00Z"
      const updates: Record<string, ProviderSummaryView["updateState"]> = {}
      for (let i = 0; i < providers.length; i += 1) {
        const p = providers[i]!
        if (input.harnessId !== undefined && p.harnessId !== input.harnessId) continue
        const state: ProviderSummaryView["updateState"] =
          p.harnessId === "devin"
            ? { status: "available", availableVersion: "2.1.0", lastCheckedAt }
            : { status: "idle", lastCheckedAt }
        providers[i] = { ...p, updateState: state }
        updates[p.harnessId] = state
      }
      return { checkedAt: lastCheckedAt, updates }
    },
    "providers.update": async (input: { readonly harnessId: string; readonly fromSource?: boolean }) => {
      rpcCalls.push({ method: "providers.update", input })
      const nextState: ProviderSummaryView["updateState"] = { status: "idle", message: "Updated cleanly" }
      updateProvider(input.harnessId, (p) => ({
        ...p,
        version: p.updateState.availableVersion ?? "2.1.0",
        updateState: nextState,
      }))
      return { harnessId: input.harnessId, version: "2.1.0", updateState: nextState }
    },
    "providers.env.set": async (input: {
      readonly scope: ProviderScope
      readonly envScope: ProviderEnvScope
      readonly key: string
      readonly value: string
      readonly isSecret: boolean
    }) => {
      rpcCalls.push({ method: "providers.env.set", input })
      const entry: ProviderEnvEntryView = {
        key: input.key,
        scope: input.envScope,
        value: input.isSecret ? null : input.value,
        isSecret: input.isSecret,
        hasValue: true,
        updatedAt: "2026-12-04T01:00:00Z",
      }
      const targetHarness = input.envScope.kind === "harness" ? input.envScope.harnessId : providers[0]?.harnessId
      if (targetHarness !== undefined) {
        updateProvider(targetHarness, (p) => ({
          ...p,
          env: [...p.env.filter((e) => !(e.key === input.key && envScopeMatches(e.scope, input.envScope))), entry],
        }))
      }
      return { entry }
    },
    "providers.env.remove": async (input: {
      readonly scope: ProviderScope
      readonly envScope: ProviderEnvScope
      readonly key: string
    }) => {
      rpcCalls.push({ method: "providers.env.remove", input })
      for (let i = 0; i < providers.length; i += 1) {
        const p = providers[i]!
        providers[i] = {
          ...p,
          env: p.env.filter((e) => !(e.key === input.key && envScopeMatches(e.scope, input.envScope))),
        }
      }
      return { removed: true }
    },
    "providers.auth.start": async (input: { readonly harnessId: string; readonly methodId?: string; readonly apiKey?: string }) => {
      rpcCalls.push({ method: "providers.auth.start", input })
      if (input.apiKey !== undefined) {
        const account: ProviderAccountView = {
          accountId: "api_key_1",
          label: "API key",
          active: true,
          recordedAt: "2026-12-04T01:00:00Z",
          ownership: "steward-local",
        }
        updateProvider(input.harnessId, (p) => ({
          ...p,
          authStatus: "signed-in",
          accounts: [account, ...p.accounts.map((a) => ({ ...a, active: false }))],
        }))
        return { harnessId: input.harnessId, status: "signed-in" as const, account }
      }
      return {
        harnessId: input.harnessId,
        status: "pending" as const,
        attemptId: "att_1",
        mode: "code" as const,
        url: "https://auth.example.com/login",
        instructions: "Paste authorization code",
      }
    },
    "providers.auth.complete": async (input: { readonly harnessId: string; readonly attemptId: string; readonly codeOrRedirect?: string }) => {
      rpcCalls.push({ method: "providers.auth.complete", input })
      const account: ProviderAccountView = {
        accountId: "acc_1",
        label: "alice@example.com",
        active: true,
        recordedAt: "2026-12-04T01:00:00Z",
        ownership: "steward-local",
      }
      updateProvider(input.harnessId, (p) => ({
        ...p,
        authStatus: "signed-in",
        accounts: [account, ...p.accounts.filter((a) => a.accountId !== account.accountId).map((a) => ({ ...a, active: false }))],
      }))
      return { harnessId: input.harnessId, status: "signed-in" as const, account }
    },
    "providers.auth.cancel": async (input: { readonly harnessId: string; readonly attemptId?: string }) => {
      rpcCalls.push({ method: "providers.auth.cancel", input })
      return { harnessId: input.harnessId, cancelled: true }
    },
    "providers.auth.switchAccount": async (input: { readonly harnessId: string; readonly accountId: string }) => {
      rpcCalls.push({ method: "providers.auth.switchAccount", input })
      const updated = updateProvider(input.harnessId, (p) => ({
        ...p,
        accounts: p.accounts.map((a) => ({ ...a, active: a.accountId === input.accountId })),
      }))
      const activeAccount = updated.accounts.find((a) => a.active) ?? updated.accounts[0]!
      return { harnessId: input.harnessId, activeAccount }
    },
    "providers.auth.renameAccount": async (input: { readonly harnessId: string; readonly accountId: string; readonly label: string }) => {
      rpcCalls.push({ method: "providers.auth.renameAccount", input })
      let renamed: ProviderAccountView | undefined
      updateProvider(input.harnessId, (p) => ({
        ...p,
        accounts: p.accounts.map((a) => {
          if (a.accountId !== input.accountId) return a
          renamed = { ...a, label: input.label }
          return renamed
        }),
      }))
      if (renamed === undefined) throw new Error(`Unknown account: ${input.accountId}`)
      return { harnessId: input.harnessId, account: renamed }
    },
    "providers.auth.logout": async (input: { readonly harnessId: string; readonly accountId?: string }) => {
      rpcCalls.push({ method: "providers.auth.logout", input })
      updateProvider(input.harnessId, (p) => {
        if (input.accountId === undefined) {
          return { ...p, authStatus: "signed-out", accounts: [] }
        }
        const remaining = p.accounts.filter((a) => a.accountId !== input.accountId)
        if (remaining.length === 0) {
          return { ...p, authStatus: "signed-out", accounts: [] }
        }
        const hasActive = remaining.some((a) => a.active)
        return {
          ...p,
          authStatus: "signed-in",
          accounts: hasActive
            ? remaining
            : remaining.map((a, idx) => ({ ...a, active: idx === 0 })),
        }
      })
      return { harnessId: input.harnessId, signedOut: true }
    },
    events: {
      on: (name: string, listener: (event: ProvidersChangedEvent) => void) => {
        if (name !== "providers.changed" || changedListeners === undefined) return () => {}
        changedListeners.add(listener)
        return () => {
          changedListeners.delete(listener)
        }
      },
    },
  }
}

describe("Provider settings TUI surfaces (R4)", () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  test("tui.tsx exercises full provider lifecycle, runtimeVariant, auth, env masking, updates, and add provider", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = sampleProviders()
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)
    const promptQueue: string[] = []
    let ctxHost: ReturnType<typeof createTestContext> | undefined

    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-proj", {
          client: {
            rpc: (definition: { readonly id: string }) => {
              expect(definition.id).toBe(STEWARD_PROVIDER_RPC.id)
              return rpcClient
            },
          },
          promptAnswer: () => promptQueue.shift() ?? "",
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => {
      if (!rendered.renderer.isDestroyed) rendered.renderer.destroy()
    })

    try {
      await tick(rendered)
      expect(ctxHost).toBeDefined()
      const layerFactories: Array<() => Layer> = []
      const origLayer = ctxHost!.context.keymap.layer
      Reflect.set(ctxHost!.context.keymap, "layer", (factory: () => Layer) => {
        layerFactories.push(factory)
        origLayer(factory)
      })
      await tuiPlugin.setup(ctxHost!.context)

      const registeredCommands = layerFactories.flatMap((factory) => factory().commands ?? [])
      const providerCmd = registeredCommands.find(
        (cmd) => cmd.id === "steward.acp.harnesses" && cmd.slash?.name === "acp-harnesses",
      )
      expect(providerCmd?.id).toBe("steward.acp.harnesses")
      expect(providerCmd?.slash?.aliases).toEqual(["harnesses", "acp"])

      ctxHost!.dispatch(providerCmd!.id!)
      expect(ctxHost!.dialogOpen()).toBe(true)

      const initialText = await untilFrame(
        rendered,
        (f) => f.includes("Antigravity") && f.includes("AGY_TOKEN"),
      )
      expect(initialText).toContain("Antigravity")
      expect(initialText).toContain("Devin")
      expect(initialText).toContain("GitHub Copilot")
      expect(initialText).toContain("AGY_TOKEN")
      expect(initialText).toContain("(secret)")
      expect(rpcCalls.some((c) => c.method === "providers.list")).toBe(true)

      // 1. Toggle enable ('e')
      rendered.mockInput.pressKey("e")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.setEnabled")).toBe(true)
      expect(frame(rendered)).toContain("[OFF]")

      // 2. Toggle scope ('s') -> project scope
      rendered.mockInput.pressKey("s")
      await tick(rendered, 40)
      expect(
        rpcCalls.some(
          (c) =>
            c.method === "providers.list" &&
            typeof c.input === "object" &&
            c.input !== null &&
            Reflect.get(c.input, "scope")?.kind === "project",
        ),
      ).toBe(true)

      // 3. Cycle bridge isolation ('i')
      rendered.mockInput.pressKey("i")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.setBridgeMode")).toBe(true)

      // 4. Edit binary path ('b')
      promptQueue.push("/custom/bin/agy")
      rendered.mockInput.pressKey("b")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.setBinaryPath")).toBe(true)
      expect(frame(rendered)).toContain("/custom/bin/agy")

      // 5. Auth flow ('a'): start OAuth -> complete -> switchAccount -> logout
      const answeredSelects = new Set<object>()
      const pickSelect = async (titleIncludes: string) => {
        for (let i = 0; i < 40; i += 1) {
          const latest = ctxHost!.selects[ctxHost!.selects.length - 1]
          if (latest && !answeredSelects.has(latest)) {
            const idx = latest.options.findIndex((o) => o.title.includes(titleIncludes))
            if (idx >= 0) {
              answeredSelects.add(latest)
              ctxHost!.respondSelect(idx)
              await tick(rendered, 30)
              return
            }
          }
          await tick(rendered, 20)
        }
        const last = ctxHost!.selects[ctxHost!.selects.length - 1]
        throw new Error(
          `Timed out waiting for select option containing "${titleIncludes}" (latest="${last?.title ?? "none"}", options=${JSON.stringify(last?.options.map((o) => o.title) ?? [])})`,
        )
      }

      promptQueue.push("Alice Primary")
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Sign in with OAuth")
      await pickSelect("Isolated per-account directory")
      expect(rpcCalls.some((c) => c.method === "providers.auth.start")).toBe(true)

      promptQueue.push("oauth-code-xyz")
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Complete pending sign-in")
      expect(rpcCalls.some((c) => c.method === "providers.auth.complete")).toBe(true)

      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Switch active account")
      await pickSelect("bob@example.com")
      expect(rpcCalls.some((c) => c.method === "providers.auth.switchAccount")).toBe(true)

      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Sign out / revoke")
      await pickSelect("bob@example.com")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.auth.logout")).toBe(true)

      // 6. Env flow ('v'): add secret variable (must not echo plaintext) -> remove variable
      promptQueue.push("MY_SECRET_KEY", "super-secret-value")
      rendered.mockInput.pressKey("v")
      await tick(rendered, 20)
      await pickSelect("+ Add variable")
      await tick(rendered, 20)
      await pickSelect("Per-harness")
      await tick(rendered, 20)
      await pickSelect("Secret (write-only, never echoed)")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.env.set")).toBe(true)
      const afterEnvSet = frame(rendered)
      expect(afterEnvSet).toContain("MY_SECRET_KEY")
      expect(afterEnvSet).not.toContain("super-secret-value")

      rendered.mockInput.pressKey("v")
      await tick(rendered, 20)
      await pickSelect("Remove MY_SECRET_KEY")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.env.remove")).toBe(true)

      // 7. Navigate to Devin -> apply update ('shift+u') & check updates ('u')
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      rendered.mockInput.pressKey("u")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.checkUpdates")).toBe(true)
      rendered.mockInput.pressKey("u", { shift: true })
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.update")).toBe(true)

      // 8. Navigate to GitHub Copilot -> switch runtimeVariant ('m')
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      expect(frame(rendered)).toContain("Runtime variant [m]: cli")
      rendered.mockInput.pressKey("m")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.setRuntimeVariant")).toBe(true)
      expect(frame(rendered)).toContain("language-server")

      // 9. Add open-source provider ('n': claude-acp) -> trigger fromSource update ('f')
      promptQueue.push("claude-acp", "Claude ACP")
      rendered.mockInput.pressKey("n")
      await tick(rendered, 50)
      expect(rpcCalls.some((c) => c.method === "providers.add")).toBe(true)
      expect(frame(rendered)).toContain("Claude ACP")

      rendered.mockInput.pressKey("f")
      await tick(rendered, 40)
      expect(
        rpcCalls.some(
          (c) =>
            c.method === "providers.update" &&
            typeof c.input === "object" &&
            c.input !== null &&
            Reflect.get(c.input, "harnessId") === "claude-acp" &&
            Reflect.get(c.input, "fromSource") === true,
        ),
      ).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }
  })

  test("provider-ui-format respects authKind first, deterministic nowMs clock, and UI-only supportsFromSourceUi", () => {
    expect(authKindForHarness("antigravity", true)).toBe("oauth-personal")
    expect(authKindForHarness("unknown-custom", true)).toBe("oauth-browser")
    expect(authKindForHarness("unknown-custom", false)).toBe("external")

    const nowMs = Date.parse("2026-12-05T12:00:00.000Z")
    expect(formatRelativeChecked("2026-12-05T11:55:00.000Z", "Checked ", nowMs)).toBe("Checked 5m ago")
    expect(formatRelativeChecked("2026-12-05T10:00:00.000Z", undefined, nowMs)).toBe("2h ago")
    expect(formatRelativeChecked("2026-12-03T10:00:00.000Z", "Checked ", nowMs)).toBe("Checked 2026-12-03")
    expect(formatRelativeChecked(null, "Checked ", nowMs)).toBe("Not checked yet")

    // Derived from profile supply-chain policy: only claude-acp (and the
    // steward pseudo-harness) support open-source updates; Copilot's
    // proprietary CLI/LS must never offer an always-refused action.
    expect(supportsFromSourceUi("claude-acp")).toBe(true)
    expect(supportsFromSourceUi("github-copilot")).toBe(false)
    expect(supportsFromSourceUi("devin")).toBe(false)
    expect(supportsFromSourceUi("antigravity")).toBe(false)
    expect(supportsFromSourceUi("cursor")).toBe(false)
    expect(supportsFromSourceUi("steward")).toBe(false)
    // Parity: descriptor visibility must match profile supply-chain policy
    // for every registered harness (the RPC refuses fromSource on false).
    for (const profile of REGISTERED_PROFILES) {
      expect(harnessUiDescriptor(profile.id).showFromSourceOption).toBe(supportsOpenSourceUpdate(profile.id))
    }

    expect(accountOwnershipLabel("opencode-connect")).toBe("OpenCode /connect")
    expect(accountOwnershipLabel("steward-local")).toBe("Steward local")
    for (const id of ["antigravity", "devin", "claude-acp", "cursor", "github-copilot", "custom"]) {
      const guidance = harnessUiDescriptor(id).signInGuidance
      expect(guidance).toContain("/connect")
      expect(guidance).not.toContain("separate from OpenCode native")
      expect(guidance).not.toContain("ACP lane")
    }
  })

  test("tuiPlugin.setup and createProvidersTuiState own reactive state via createRoot and dispose cleanly", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = sampleProviders()
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)
    let ctxHost: ReturnType<typeof createTestContext> | undefined

    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-root-proj", {
          client: {
            rpc: (definition: { readonly id: string }) => {
              expect(definition.id).toBe(STEWARD_PROVIDER_RPC.id)
              return rpcClient
            },
          },
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => {
      if (!rendered.renderer.isDestroyed) rendered.renderer.destroy()
    })

    const warnings: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "))
    }

    try {
      await tick(rendered)
      expect(getOwner()).toBeNull()

      const setupCleanup = await tuiPlugin.setup(ctxHost!.context)
      expect(typeof setupCleanup).toBe("function")

      // Opening from a plain command callback runs outside any Solid owner and must create an owned root.
      ctxHost!.dispatch("steward.acp.harnesses")
      const openFrame = await untilFrame(rendered, (f) => f.includes("Antigravity") && f.includes("Devin"))
      expect(openFrame).not.toContain("ACP lane")
      expect(openFrame).not.toContain("separate from OpenCode native")

      // Mutate state on open #1 (toggle scope to project), close via Escape, then re-open via command -> prior state disposed, fresh scope restored.
      rendered.mockInput.pressKey("s")
      await tick(rendered, 40)
      expect(frame(rendered)).toContain("Project: /tmp/tui-root-proj")

      rendered.mockInput.pressEscape()
      await tick(rendered, 30)
      expect(ctxHost!.dialogOpen()).toBe(false)

      ctxHost!.dispatch("steward.acp.harnesses")
      await untilFrame(rendered, (f) => f.includes("All projects"))
      expect(frame(rendered)).toContain("All projects")

      // Direct createProvidersTuiState outside Solid owner must create an owned memo that stops recomputing once disposed.
      const standalone = createProvidersTuiState(ctxHost!.context, () => {})
      expect(typeof standalone.dispose).toBe("function")
      await standalone.refresh()
      standalone.setSelectedHarnessId("devin")
      expect(standalone.selectedProvider()?.harnessId).toBe("devin")
      standalone.dispose()
      standalone.setSelectedHarnessId("antigravity")
      expect(standalone.selectedProvider()?.harnessId).toBe("devin")

      if (typeof setupCleanup === "function") await setupCleanup()
      expect(warnings.some((w) => w.includes("computations created outside"))).toBe(false)
    } finally {
      console.warn = origWarn
      rendered.renderer.destroy()
    }
  })

  test("TUI renders ownership labels, scopes Steward-local logout to exact accountId alongside /connect, and guards /connect-only accounts", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers: ProviderSummaryView[] = [
      {
        harnessId: "antigravity",
        providerId: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        version: "1.5.24",
        binaryPath: "/usr/local/bin/agy",
        detectedBinaryPath: "/usr/local/bin/agy",
        bridgeMode: "same-provider",
        authKind: "oauth-personal",
        authStatus: "signed-in",
        accounts: [
          {
            accountId: "acc_connect",
            label: "alice@connect.example",
            active: true,
            recordedAt: "2026-12-06T00:00:00Z",
            ownership: "opencode-connect",
          },
          {
            accountId: "acc_local",
            label: "bob@local.example",
            active: false,
            recordedAt: "2026-12-06T00:00:00Z",
            ownership: "steward-local",
          },
        ],
        env: [],
        updateState: { status: "idle" },
      },
      {
        harnessId: "devin",
        providerId: "devin",
        displayName: "Devin",
        enabled: true,
        version: "3000.16.16",
        binaryPath: null,
        detectedBinaryPath: "/usr/local/bin/devin",
        bridgeMode: "same-provider",
        authKind: "oauth-browser",
        authStatus: "signed-in",
        accounts: [
          {
            accountId: "dev_connect",
            label: "devin@connect.example",
            active: true,
            recordedAt: "2026-12-06T00:00:00Z",
            ownership: "opencode-connect",
          },
        ],
        env: [],
        updateState: { status: "idle" },
      },
    ]
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)
    const promptQueue: string[] = []
    let ctxHost: ReturnType<typeof createTestContext> | undefined

    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-ownership", {
          client: {
            rpc: (definition: { readonly id: string }) => {
              expect(definition.id).toBe(STEWARD_PROVIDER_RPC.id)
              return rpcClient
            },
          },
          promptAnswer: () => promptQueue.shift() ?? "",
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => {
      if (!rendered.renderer.isDestroyed) rendered.renderer.destroy()
    })

    const answeredSelects = new Set<object>()
    const pickSelect = async (titleIncludes: string) => {
      for (let i = 0; i < 40; i += 1) {
        const latest = ctxHost!.selects[ctxHost!.selects.length - 1]
        if (latest && !answeredSelects.has(latest)) {
          const idx = latest.options.findIndex((o) => o.title.includes(titleIncludes))
          if (idx >= 0) {
            answeredSelects.add(latest)
            ctxHost!.respondSelect(idx)
            await tick(rendered, 30)
            return
          }
        }
        await tick(rendered, 20)
      }
      const last = ctxHost!.selects[ctxHost!.selects.length - 1]
      throw new Error(`Timed out waiting for select "${titleIncludes}" (latest=${last?.title ?? "none"})`)
    }

    try {
      await tick(rendered)
      const cleanup = await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      const initialFrame = await untilFrame(rendered, (f) => f.includes("alice@connect.example"))
      expect(initialFrame).toContain("OpenCode /connect")
      expect(initialFrame).toContain("Steward local")
      expect(initialFrame).not.toContain("ACP lane")
      expect(initialFrame).not.toContain("separate from OpenCode native")

      // Mixed accounts: Rename selects the sole steward-local account directly without touching /connect.
      promptQueue.push("Bob Work Local")
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Rename saved account")
      await tick(rendered, 40)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.renameAccount",
        input: { harnessId: "antigravity", accountId: "acc_local", label: "Bob Work Local" },
      })

      // Mixed accounts: Sign out sends exact accountId for the sole steward-local account, leaving /connect intact.
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Sign out / revoke")
      await tick(rendered, 40)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.logout",
        input: { harnessId: "antigravity", accountId: "acc_local" },
      })
      expect(providers[0]!.accounts.map((a) => a.accountId)).toEqual(["acc_connect"])

      // Switch to Devin (only opencode-connect account): Rename and Sign out must refuse with /connect guidance and zero RPC calls.
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      const logoutCallsBefore = rpcCalls.filter((c) => c.method === "providers.auth.logout").length
      const renameCallsBefore = rpcCalls.filter((c) => c.method === "providers.auth.renameAccount").length

      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Rename saved account")
      await tick(rendered, 40)
      expect(rpcCalls.filter((c) => c.method === "providers.auth.renameAccount").length).toBe(renameCallsBefore)
      expect(frame(rendered)).toContain("/connect")

      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Sign out / revoke")
      await tick(rendered, 40)
      expect(rpcCalls.filter((c) => c.method === "providers.auth.logout").length).toBe(logoutCallsBefore)
      expect(frame(rendered)).toContain("/connect")

      if (typeof cleanup === "function") await cleanup()
    } finally {
      rendered.renderer.destroy()
    }
  })

  test("tui.tsx Esc/onClose disposes sharedState immediately while prompt replacement survives, and standalone ProvidersDialog survives unmount+reopen", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = sampleProviders()
    const baseRpcClient = createMockStewardRpcClient(providers, rpcCalls)
    const setEnabledGate: { hold: boolean; release?: () => void } = { hold: false }
    const releaseSetEnabledGate = (): void => {
      const fn = setEnabledGate.release
      setEnabledGate.release = undefined
      setEnabledGate.hold = false
      fn?.()
    }
    const rpcClient = {
      ...baseRpcClient,
      "providers.setEnabled": async (input: { readonly scope: ProviderScope; readonly harnessId: string; readonly enabled: boolean }) => {
        if (setEnabledGate.hold) {
          await new Promise<void>((resolve) => {
            setEnabledGate.release = resolve
          })
        }
        return baseRpcClient["providers.setEnabled"](input)
      },
    }

    const promptQueue: Array<string | undefined> = []
    let ctxHost: ReturnType<typeof createTestContext> | undefined

    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-disposal-proj", {
          client: {
            rpc: (definition: { readonly id: string }) => {
              expect(definition.id).toBe(STEWARD_PROVIDER_RPC.id)
              return rpcClient
            },
          },
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => {
      if (!rendered.renderer.isDestroyed) rendered.renderer.destroy()
    })

    try {
      await tick(rendered)
      const origShow = ctxHost!.context.ui.dialog.show
      const registeredOnClose: Array<(() => void) | undefined> = []
      let promptReplacedDialog = false
      Reflect.set(ctxHost!.context.ui.dialog, "show", (renderFn: () => unknown, onClose?: () => void) => {
        registeredOnClose.push(onClose)
        Reflect.apply(origShow, ctxHost!.context.ui.dialog, [renderFn, onClose])
      })
      Reflect.set(ctxHost!.context.ui.dialog, "prompt", async () => {
        // Mirror OpenCode V2 DialogProvider: prompt replaces the open dialog, firing onClose & unmounting it.
        promptReplacedDialog = true
        ctxHost!.context.ui.dialog.show(() => null)
        await tick(rendered, 15)
        const answer = promptQueue.shift()
        ctxHost!.context.ui.dialog.clear()
        return answer
      })

      // (a1) tui.tsx passes onClose: prompt-flow dialog replacement keeps sharedState alive, Esc disposes immediately.
      const setupCleanup = await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      await untilFrame(rendered, (f) => f.includes("Antigravity") && f.includes("Devin"))
      expect(typeof registeredOnClose[registeredOnClose.length - 1]).toBe("function")

      promptQueue.push("/reopened/tui/agy")
      rendered.mockInput.pressKey("b")
      await untilFrame(rendered, (f) => f.includes("/reopened/tui/agy"))
      expect(promptReplacedDialog).toBe(true)
      expect(rpcCalls.some((c) => c.method === "providers.setBinaryPath")).toBe(true)

      // Live memo still works after prompt-flow reopen.
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      expect(frame(rendered)).toContain("Devin")

      // Pressing Esc while an RPC action is in flight disposes sharedState via onClose so post-await refresh never fires.
      setEnabledGate.hold = true
      rendered.mockInput.pressKey("e")
      await tick(rendered, 20)
      const listBeforeEsc = rpcCalls.filter((c) => c.method === "providers.list").length
      rendered.mockInput.pressEscape()
      await tick(rendered, 20)
      expect(ctxHost!.dialogOpen()).toBe(false)

      releaseSetEnabledGate()
      await tick(rendered, 40)
      expect(rpcCalls.filter((c) => c.method === "providers.list").length).toBe(listBeforeEsc)

      // Direct createProvidersTuiState verifies inPromptFlow across flow()+reopen() and blocks reopen() after dispose().
      let inPromptDuringReopen = false
      let reopenCount = 0
      const directState = createProvidersTuiState(ctxHost!.context, () => {
        reopenCount += 1
        inPromptDuringReopen = directState.inPromptFlow()
      })
      await directState.refresh()
      expect(directState.inPromptFlow()).toBe(false)
      promptQueue.push("/direct/bin/agy")
      await directState.editBinaryPath()
      expect(reopenCount).toBe(1)
      expect(inPromptDuringReopen).toBe(true)
      expect(directState.inPromptFlow()).toBe(false)

      // Disposing mid-prompt-flow suppresses post-await RPC writes and reopen().
      const blockedPrompt: { resolve?: (v: string | undefined) => void } = {}
      const prevPrompt = ctxHost!.context.ui.dialog.prompt
      Reflect.set(ctxHost!.context.ui.dialog, "prompt", () =>
        new Promise<string | undefined>((resolve) => {
          blockedPrompt.resolve = resolve
        }),
      )
      const setBinBeforeDispose = rpcCalls.filter((c) => c.method === "providers.setBinaryPath").length
      const pendingEdit = directState.editBinaryPath()
      expect(directState.inPromptFlow()).toBe(true)
      directState.dispose()
      blockedPrompt.resolve?.("/should/not/apply")
      await pendingEdit
      expect(reopenCount).toBe(1)
      expect(directState.inPromptFlow()).toBe(false)
      expect(rpcCalls.filter((c) => c.method === "providers.setBinaryPath").length).toBe(setBinBeforeDispose)
      Reflect.set(ctxHost!.context.ui.dialog, "prompt", prevPrompt)

      if (typeof setupCleanup === "function") await setupCleanup()

      // (a2) Standalone <ProvidersDialog /> (no props.state) survives prompt-flow unmount+reopen without disposing ownedState.
      promptReplacedDialog = false
      ctxHost!.context.ui.dialog.show(() => createComponent(ProvidersDialog, { ctx: ctxHost!.context }))
      await untilFrame(rendered, (f) => f.includes("Antigravity") && f.includes("Devin"))

      promptQueue.push("/standalone/reopened/agy")
      rendered.mockInput.pressKey("b")
      await untilFrame(rendered, (f) => f.includes("/standalone/reopened/agy"))
      expect(promptReplacedDialog).toBe(true)
      expect(frame(rendered)).toContain("/standalone/reopened/agy")

      // Owned state's reactive memo and refresh() remain live after standalone reopen.
      const listBeforeStandaloneRefresh = rpcCalls.filter((c) => c.method === "providers.list").length
      rendered.mockInput.pressKey("r")
      await tick(rendered, 40)
      expect(rpcCalls.filter((c) => c.method === "providers.list").length).toBeGreaterThan(listBeforeStandaloneRefresh)
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      expect(frame(rendered)).toContain("Devin")

      // Closing the reopened standalone dialog via Esc disposes ownedState so an in-flight action skips post-await refresh.
      setEnabledGate.hold = true
      rendered.mockInput.pressKey("e")
      await tick(rendered, 20)
      const listBeforeStandaloneEsc = rpcCalls.filter((c) => c.method === "providers.list").length
      rendered.mockInput.pressEscape()
      await tick(rendered, 20)
      expect(ctxHost!.dialogOpen()).toBe(false)
      releaseSetEnabledGate()
      await tick(rendered, 40)
      expect(rpcCalls.filter((c) => c.method === "providers.list").length).toBe(listBeforeStandaloneEsc)
    } finally {
      rendered.renderer.destroy()
    }
  })

  test("m-3: ProvidersDetailPane renders catalog discovery states across driven TUI frames and ProvidersRuntimeSection renders runtimeVariantLabels & discovery in GUI", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const base = sampleProviders()
    const providers: ProviderSummaryView[] = [
      base[0]!,
      {
        ...base[1]!,
        discovery: {
          outcome: "observed",
          attemptedAt: "2026-12-07T10:00:00.000Z",
          observedAt: "2026-12-07T10:00:00.000Z",
        },
      },
      {
        ...base[2]!,
        discovery: {
          outcome: "auth-required",
          attemptedAt: "2026-12-07T10:00:00.000Z",
          detail: "run copilot auth login",
        },
      },
    ]
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)
    let ctxHost: ReturnType<typeof createTestContext> | undefined

    // 1. TUI ProvidersDetailPane driven-frame assertions (absent, observed, auth-required + detail).
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-proj", {
          client: {
            rpc: (definition: { readonly id: string }) => {
              expect(definition.id).toBe(STEWARD_PROVIDER_RPC.id)
              return rpcClient
            },
          },
          promptAnswer: () => "",
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => {
      if (!rendered.renderer.isDestroyed) rendered.renderer.destroy()
    })

    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")

      const agyFrame = await untilFrame(rendered, (f) => f.includes("Runtime · Antigravity"))
      expect(agyFrame).not.toContain("Discovery:")

      rendered.mockInput.pressArrow("down")
      const devinFrame = await untilFrame(rendered, (f) => f.includes("Runtime · Devin") && f.includes("Discovery: observed"))
      expect(devinFrame).toContain("Discovery: observed")
      expect(devinFrame).not.toContain("Discovery: observed —")

      rendered.mockInput.pressArrow("down")
      const copilotFrame = await untilFrame(
        rendered,
        (f) => f.includes("Runtime · GitHub Copilot") && f.includes("run copilot auth login"),
      )
      expect(copilotFrame).toContain("Discovery: auth-required — run copilot auth login")
      expect(copilotFrame).toContain("Runtime variant [m]: cli")
    } finally {
      rendered.renderer.destroy()
    }
  })

  test("ProvidersDetailPane displays declarative binaryPath provenance from opencode.json instead of contradictory auto()", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const base = sampleProviders()
    const providers: ProviderSummaryView[] = [
      {
        ...base[1]!,
        binaryPath: null,
        declarativeBinaryPath: "/decl/opencode/devin",
        detectedBinaryPath: "/usr/local/bin/devin",
        version: "3000.99.7",
        configSources: {
          enabled: "default",
          binaryPath: "declarative",
          bridgeMode: "default",
          runtimeVariant: "default",
        },
      },
      {
        ...base[2]!,
        binaryPath: null,
        detectedBinaryPath: "/usr/local/bin/copilot",
        configSources: {
          enabled: "default",
          binaryPath: "default",
          bridgeMode: "default",
          runtimeVariant: "default",
        },
      },
    ]
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)
    let ctxHost: ReturnType<typeof createTestContext> | undefined

    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-proj-decl", {
          client: {
            rpc: () => rpcClient,
          },
          promptAnswer: () => "",
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => {
      if (!rendered.renderer.isDestroyed) rendered.renderer.destroy()
    })

    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")

      const devinFrame = await untilFrame(rendered, (f) => f.includes("Runtime · Devin"))
      expect(devinFrame).toContain("Binary path [b]: opencode.json (/decl/opencode/devin)")
      expect(devinFrame).not.toContain("auto (/usr/local/bin/devin)")

      rendered.mockInput.pressArrow("down")
      const copilotFrame = await untilFrame(rendered, (f) => f.includes("Runtime · GitHub Copilot"))
      expect(copilotFrame).toContain("Binary path [b]: auto (/usr/local/bin/copilot)")
    } finally {
      rendered.renderer.destroy()
    }
  })
})
