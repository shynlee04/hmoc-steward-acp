import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testRender, useRenderer } from "@opentui/solid"
import { createComponent, getOwner } from "solid-js"
import { buildGuiBundle } from "../scripts/build-npm"
import guiPlugin from "../src/gui"
import {
  authKindForHarness,
  authMethodForSummary,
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

const guiTempDirs: string[] = []
let cachedFreshGuiBundlePath: string | undefined

const buildFreshGuiBundle = async (): Promise<string> => {
  if (cachedFreshGuiBundlePath !== undefined && existsSync(cachedFreshGuiBundlePath)) {
    return cachedFreshGuiBundlePath
  }
  const outDir = mkdtempSync(join(tmpdir(), "steward-gui-bundle-"))
  guiTempDirs.push(outDir)
  cachedFreshGuiBundlePath = await buildGuiBundle({
    rootDir: ROOT,
    outdir: outDir,
    naming: "gui-experimental.cjs",
  })
  return cachedFreshGuiBundlePath
}

const loadCjsBundleWithRequire = (
  bundleSource: string,
  customRequire: (id: string) => unknown,
): { exports: unknown } => {
  const loadDir = mkdtempSync(join(tmpdir(), "steward-gui-load-"))
  try {
    const wrapperPath = join(loadDir, "load-gui.cjs")
    writeFileSync(
      wrapperPath,
      `module.exports = function(exports, require, module) {\n${bundleSource}\n};\n`,
      "utf8",
    )
    const load: unknown = createRequire(wrapperPath)(wrapperPath)
    if (typeof load !== "function") throw new Error("GUI bundle loader is not callable")
    const cjsMod: { exports: unknown } = { exports: {} }
    Reflect.apply(load, undefined, [cjsMod.exports, customRequire, cjsMod])
    return cjsMod
  } finally {
    rmSync(loadDir, { recursive: true, force: true })
  }
}

const sampleProviders = (): ProviderSummaryView[] => [
  {
    harnessId: "antigravity",
    providerId: "antigravity",
    displayName: "Antigravity (native delegation)",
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
    displayName: "Devin (native delegation)",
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
    displayName: "GitHub Copilot (native delegation)",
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

interface GuiHarnessProject {
  readonly id: string
  readonly canonical: string
  readonly name: string
}

interface GuiHarnessServerSpec {
  readonly id: string
  readonly name: string
  readonly builtin?: boolean
  readonly projects?: readonly GuiHarnessProject[]
  readonly rpcClient: ReturnType<typeof createMockStewardRpcClient>
}

interface LiveGuiButton {
  readonly text: string
  readonly isDisabled: () => boolean
  readonly onClick?: () => void
}

interface LiveGuiIconButton {
  readonly label: string
  readonly onClick?: () => void
}

interface LiveGuiSelect {
  readonly label: string
  readonly getValue: () => unknown
  readonly getOptions: () => ReadonlyArray<{ readonly value: unknown; readonly label: string }>
  readonly onChange?: (value: unknown) => void
}

interface LiveGuiTextInput {
  readonly label: string
  readonly getValue: () => string
  readonly onInput?: (value: string) => void
  readonly onSubmit?: () => void
}

interface LiveGuiSwitch {
  readonly label: string
  readonly isChecked: () => boolean
  readonly onChange?: (checked: boolean) => void
}

interface MockGuiDomNode {
  tag: string
  text?: string
  children: MockGuiDomNode[]
  parent?: MockGuiDomNode
  $$click?: (ev?: { stopPropagation?: () => void }) => void
  readonly firstChild: MockGuiDomNode | null
  readonly nextSibling: MockGuiDomNode | null
}

const mountGuiBundleHarness = async (options: {
  readonly servers: readonly GuiHarnessServerSpec[]
  readonly cleanups: Array<() => void>
}) => {
  const localRequire = createRequire(import.meta.url)
  const clientSolidPath = join(ROOT, "node_modules", "solid-js", "dist", "solid.cjs")
  const clientSolid: Record<string, unknown> = localRequire(clientSolidPath)
  const createRootFn = Reflect.get(clientSolid, "createRoot")
  const createRenderEffectFn = Reflect.get(clientSolid, "createRenderEffect")
  const createMemoFn = Reflect.get(clientSolid, "createMemo")
  const untrackFn = Reflect.get(clientSolid, "untrack")
  const onCleanupFn = Reflect.get(clientSolid, "onCleanup")
  expect(typeof createRootFn).toBe("function")
  expect(typeof createRenderEffectFn).toBe("function")
  expect(typeof createMemoFn).toBe("function")
  expect(typeof untrackFn).toBe("function")

  const buttons = new Map<string, LiveGuiButton>()
  const iconButtons = new Map<string, LiveGuiIconButton>()
  const selects = new Map<string, LiveGuiSelect>()
  const textInputs = new Map<string, LiveGuiTextInput>()
  const switches = new Map<string, LiveGuiSwitch>()
  const textChunks: string[] = []
  const allNodes: MockGuiDomNode[] = []
  const addedEntries: Array<{ readonly key: unknown; readonly entry: Record<string, unknown> }> = []
  const addedCss: string[] = []
  const openedSettings: string[] = []

  const flattenText = (node: unknown): string => {
    if (node === null || node === undefined || typeof node === "boolean") return ""
    if (typeof node === "string" || typeof node === "number") return String(node)
    if (Array.isArray(node)) return node.map(flattenText).join(" ")
    if (typeof node === "function") return flattenText(Reflect.apply(node, undefined, []))
    if (typeof node === "object" && "children" in node) return flattenText(Reflect.get(node, "children"))
    return ""
  }

  const registerControl = <V>(map: Map<string, V>, key: string, entry: V): void => {
    map.set(key, entry)
    if (typeof onCleanupFn === "function") {
      Reflect.apply(onCleanupFn, undefined, [
        () => {
          if (map.get(key) === entry) map.delete(key)
        },
      ])
    }
  }

  const makeDomNode = (tag: string, text?: string): MockGuiDomNode => {
    const node: MockGuiDomNode = {
      tag,
      ...(text === undefined ? {} : { text }),
      children: [],
      get firstChild() {
        return this.children[0] ?? null
      },
      get nextSibling() {
        if (!this.parent) return null
        const idx = this.parent.children.indexOf(this)
        return idx >= 0 ? (this.parent.children[idx + 1] ?? null) : null
      },
    }
    allNodes.push(node)
    return node
  }

  const parseHtmlTemplate = (html: string): MockGuiDomNode => {
    const root = makeDomNode("fragment")
    const stack: MockGuiDomNode[] = [root]
    const tokenRe = /(<\/?[a-zA-Z0-9-]+(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?>)|([^<]+)/g
    let match: RegExpExecArray | null
    while ((match = tokenRe.exec(html)) !== null) {
      const tagToken = match[1]
      const textToken = match[2]
      const current = stack[stack.length - 1]!
      if (textToken !== undefined) {
        const t = makeDomNode("#text", textToken)
        t.parent = current
        current.children.push(t)
        textChunks.push(textToken)
      } else if (tagToken !== undefined) {
        if (tagToken.startsWith("</")) {
          if (stack.length > 1) stack.pop()
        } else {
          const el = makeDomNode(tagToken.slice(1).split(/[\s/>]/)[0] ?? "div")
          el.parent = current
          current.children.push(el)
          if (!tagToken.endsWith("/>")) stack.push(el)
        }
      }
    }
    return root.children[0] ?? root
  }

  const cloneDomTree = (src: MockGuiDomNode): MockGuiDomNode => {
    const copy = makeDomNode(src.tag, src.text)
    for (const child of src.children) {
      const childCopy = cloneDomTree(child)
      childCopy.parent = copy
      copy.children.push(childCopy)
    }
    return copy
  }

  const nodeText = (node: MockGuiDomNode): string =>
    node.text !== undefined ? node.text : node.children.map(nodeText).join(" ")

  const isMockDomNode = (v: unknown): v is MockGuiDomNode =>
    typeof v === "object" &&
    v !== null &&
    "tag" in v &&
    "children" in v &&
    "firstChild" in v &&
    "nextSibling" in v &&
    Array.isArray(Reflect.get(v, "children"))

  const mountReactiveValue = (parent: MockGuiDomNode | undefined, value: unknown): void => {
    if (value === null || value === undefined || typeof value === "boolean") return
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value)
      textChunks.push(text)
      if (parent) {
        const textNode = makeDomNode("#text", text)
        textNode.parent = parent
        parent.children.push(textNode)
      }
      return
    }
    if (typeof value === "function" && typeof createRenderEffectFn === "function") {
      Reflect.apply(createRenderEffectFn, undefined, [
        () => {
          mountReactiveValue(parent, Reflect.apply(value, undefined, []))
        },
      ])
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) mountReactiveValue(parent, item)
      return
    }
    if (isMockDomNode(value) && parent && !parent.children.includes(value)) {
      value.parent = parent
      parent.children.push(value)
    }
  }

  const solidWebMock = {
    template: (html: string) => {
      const blueprint = parseHtmlTemplate(html)
      return () => cloneDomTree(blueprint)
    },
    createComponent: (comp: (p: Record<string, unknown>) => unknown, props: Record<string, unknown>) =>
      typeof untrackFn === "function" ? Reflect.apply(untrackFn, undefined, [() => comp(props)]) : comp(props),
    insert: (parent: MockGuiDomNode, accessor: unknown) => {
      mountReactiveValue(parent, accessor)
    },
    memo: (fn: () => unknown) =>
      typeof createMemoFn === "function" ? Reflect.apply(createMemoFn, undefined, [fn]) : fn,
    effect: (fn: (prev: unknown) => unknown, init?: unknown) => {
      if (typeof createRenderEffectFn === "function") {
        Reflect.apply(createRenderEffectFn, undefined, [fn, init])
      }
    },
    setStyleProperty: () => {},
    setAttribute: () => {},
    className: () => {},
    delegateEvents: () => {},
    addEventListener: () => {},
  }

  const uiMock = {
    SettingsLayout: (p: Record<string, unknown>) => {
      textChunks.push(flattenText(p["title"]), flattenText(p["description"]))
      return [p["actions"], p["children"]]
    },
    SettingsSection: (p: Record<string, unknown>) => [p["title"], p["children"], p["footer"]],
    SettingsRow: (p: Record<string, unknown>) => {
      const title = flattenText(p["title"])
      const desc = flattenText(p["description"])
      if (title) textChunks.push(title)
      if (desc) textChunks.push(desc)
      return [p["title"], p["description"], p["children"]]
    },
    Select: (p: Record<string, unknown>) => {
      const label = String(p["label"] ?? "")
      const onChange = typeof p["onChange"] === "function" ? p["onChange"] : undefined
      registerControl(selects, label, {
        label,
        getValue: () => p["value"],
        getOptions: () => {
          const raw = p["options"]
          const out: Array<{ readonly value: unknown; readonly label: string }> = []
          if (Array.isArray(raw)) {
            for (const item of raw) {
              if (typeof item === "object" && item !== null) {
                out.push({ value: Reflect.get(item, "value"), label: String(Reflect.get(item, "label") ?? "") })
              }
            }
          }
          return out
        },
        onChange: onChange ? (v) => Reflect.apply(onChange, undefined, [v]) : undefined,
      })
      return null
    },
    Button: (p: Record<string, unknown>) => {
      const text = flattenText(p["children"]).trim()
      const onClick = typeof p["onClick"] === "function" ? p["onClick"] : undefined
      registerControl(buttons, text, {
        text,
        isDisabled: () => Boolean(p["disabled"]),
        onClick: onClick ? () => Reflect.apply(onClick, undefined, []) : undefined,
      })
      return p["children"]
    },
    IconButton: (p: Record<string, unknown>) => {
      const label = String(p["label"] ?? "")
      const onClick = typeof p["onClick"] === "function" ? p["onClick"] : undefined
      registerControl(iconButtons, label, {
        label,
        onClick: onClick ? () => Reflect.apply(onClick, undefined, []) : undefined,
      })
      return null
    },
    Switch: (p: Record<string, unknown>) => {
      const label = String(p["label"] ?? "")
      const onChange = typeof p["onChange"] === "function" ? p["onChange"] : undefined
      registerControl(switches, label, {
        label,
        isChecked: () => Boolean(p["checked"]),
        onChange: onChange ? (v) => Reflect.apply(onChange, undefined, [v]) : undefined,
      })
      return null
    },
    TextInput: (p: Record<string, unknown>) => {
      const label = String(p["label"] ?? "")
      const onInput = typeof p["onInput"] === "function" ? p["onInput"] : undefined
      const onSubmit = typeof p["onSubmit"] === "function" ? p["onSubmit"] : undefined
      registerControl(textInputs, label, {
        label,
        getValue: () => String(p["value"] ?? ""),
        onInput: onInput ? (v) => Reflect.apply(onInput, undefined, [v]) : undefined,
        onSubmit: onSubmit ? () => Reflect.apply(onSubmit, undefined, []) : undefined,
      })
      return null
    },
    Loader: () => null,
    Icon: () => null,
    Tooltip: (p: Record<string, unknown>) => p["children"],
  }

  const serverRefs = options.servers.map((spec, idx) => ({
    id: spec.id,
    name: spec.name,
    url: `http://127.0.0.1:${4096 + idx}`,
    local: idx === 0,
    builtin: spec.builtin ?? idx === 0,
    compatible: true,
    connected: true,
    data: {
      project: {
        list: () =>
          (spec.projects ?? []).map((proj) => ({
            id: proj.id,
            canonical: proj.canonical,
            name: proj.name,
            time: { created: 0, updated: 0 },
            sandboxes: [],
          })),
      },
    },
    client: {
      rpc: (definition: { readonly id: string }) => {
        expect(definition.id).toBe(STEWARD_PROVIDER_RPC.id)
        return spec.rpcClient
      },
    },
  }))

  const guiCtx: Record<string, unknown> = {
    id: "hivemind-steward-oc-devin",
    add: (key: unknown, entry: Record<string, unknown> | string) => {
      if (typeof entry === "string") {
        addedCss.push(entry)
        addedEntries.push({ key, entry: { css: entry } })
      } else {
        addedEntries.push({ key, entry })
      }
      return () => {}
    },
    layout: {
      settings: (pageId: string) => {
        openedSettings.push(pageId)
      },
    },
    toast: { show: () => ({ update: () => {}, close: () => {} }) },
    system: { openExternal: () => {}, copy: async () => {} },
    ui: uiMock,
    servers: {
      list: () => serverRefs.map((s) => s.id),
      get: (id: string) => serverRefs.find((s) => s.id === id),
    },
  }

  const bundlePath = await buildFreshGuiBundle()
  const bundleSource = readFileSync(bundlePath, "utf8")
  const bundleRequire = (id: string): unknown => {
    if (id === "solid-js") return clientSolid
    if (id === "solid-js/web") return solidWebMock
    if (id === "@opencode/plugin/gui") {
      return {
        SettingsPage: { id: "settings-page" },
        Style: { id: "style" },
        Command: { id: "command" },
        Plugin: { define: (def: Record<string, unknown>) => def },
      }
    }
    if (id === "@opencode/plugin/rpc") return { Rpc: { define: (def: Record<string, unknown>) => def } }
    throw new Error(`Unexpected external in GUI test: ${id}`)
  }
  const cjsMod = loadCjsBundleWithRequire(bundleSource, bundleRequire)
  const bundlePlugin =
    cjsMod.exports !== null && typeof cjsMod.exports === "object" && "default" in cjsMod.exports
      ? cjsMod.exports.default
      : cjsMod.exports

  const bundleSetup = Reflect.get(
    bundlePlugin !== null && typeof bundlePlugin === "object" ? bundlePlugin : {},
    "setup",
  )
  expect(typeof bundleSetup).toBe("function")
  if (typeof bundleSetup === "function") {
    await Reflect.apply(bundleSetup, bundlePlugin, [guiCtx])
  }
  expect(addedEntries.length).toBeGreaterThanOrEqual(3)
  const pageEntry = addedEntries.find((item) => item.entry["id"] === "steward-acp-harnesses")?.entry
  expect(pageEntry).toBeDefined()
  const renderFn = pageEntry!["render"]
  expect(typeof renderFn).toBe("function")

  let disposeRoot: (() => void) | undefined
  if (typeof createRootFn === "function" && typeof renderFn === "function") {
    Reflect.apply(createRootFn, undefined, [
      (d: () => void) => {
        disposeRoot = d
        options.cleanups.push(d)
        const rootTree = Reflect.apply(renderFn, pageEntry, [{}])
        mountReactiveValue(makeDomNode("root"), rootTree)
      },
    ])
  }

  const flush = async (ms = 25) => {
    await new Promise((r) => setTimeout(r, ms))
  }
  await flush(40)

  const findClickableCard = (providerName: string): (() => void) | undefined => {
    for (let i = allNodes.length - 1; i >= 0; i -= 1) {
      const node = allNodes[i]!
      if (typeof node.$$click === "function" && nodeText(node).includes(providerName)) {
        return () => node.$$click?.({ stopPropagation: () => {} })
      }
    }
    return undefined
  }

  return {
    guiCtx,
    serverRefs,
    buttons,
    iconButtons,
    selects,
    textInputs,
    switches,
    textChunks,
    addedEntries,
    addedCss,
    openedSettings,
    findClickableCard,
    flush,
    dispose: () => {
      disposeRoot?.()
    },
  }
}

describe("Provider settings TUI/GUI surfaces & CJS bundle (R4)", () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })
  afterAll(() => {
    cachedFreshGuiBundlePath = undefined
    while (guiTempDirs.length > 0) {
      const dir = guiTempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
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

  test("src/gui.tsx renders SettingsPage via createRoot, handles Project.canonical scope, and drives all runtime/env/auth/variant actions", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = sampleProviders()
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)

    const harness = await mountGuiBundleHarness({
      servers: [
        {
          id: "srv_local",
          name: "Local OpenCode",
          projects: [{ id: "proj_a", canonical: "/tmp/gui-proj-a", name: "GUI Proj A" }],
          rpcClient,
        },
      ],
      cleanups,
    })

    // Verify direct src/gui.tsx setup + dedicated SettingsPage + Style + Command + Project.canonical.
    const directEntries: Array<{ readonly key: unknown; readonly entry: Record<string, unknown> }> = []
    const directOpened: string[] = []
    const setup = guiPlugin.setup
    expect(typeof setup).toBe("function")
    if (typeof setup === "function") {
      await Reflect.apply(setup, guiPlugin, [
        {
          ...harness.guiCtx,
          add: (key: unknown, entry: Record<string, unknown> | string) => {
            directEntries.push({ key, entry: typeof entry === "string" ? { css: entry } : entry })
            return () => {}
          },
          layout: {
            settings: (pageId: string) => {
              directOpened.push(pageId)
            },
          },
        },
      ])
    }
    expect(directEntries.length).toBeGreaterThanOrEqual(3)
    const settingsReg = directEntries.find((item) => item.entry["id"] === "steward-acp-harnesses")
    expect(settingsReg).toBeDefined()
    expect(settingsReg!.entry["title"]).toBe("ACP Harnesses")
    expect(typeof settingsReg!.entry["render"]).toBe("function")
    const commandReg = directEntries.find((item) => item.entry["id"] === "acp-harnesses")
    expect(commandReg).toBeDefined()
    const runCommand = commandReg!.entry["run"]
    if (typeof runCommand === "function") Reflect.apply(runCommand, undefined, [])
    expect(directOpened).toEqual(["steward-acp-harnesses"])
    expect(harness.serverRefs[0]?.data.project.list()[0]?.canonical).toBe("/tmp/gui-proj-a")

    try {
      expect(rpcCalls.some((c) => c.method === "providers.list")).toBe(true)

      // 1. Switch scope to Project.canonical ("/tmp/gui-proj-a")
      const scopeSelect = harness.selects.get("Project scope")
      expect(scopeSelect).toBeDefined()
      expect(scopeSelect!.getOptions().some((o) => o.value === "/tmp/gui-proj-a")).toBe(true)
      scopeSelect!.onChange?.("/tmp/gui-proj-a")
      await harness.flush(30)
      expect(
        rpcCalls.some(
          (c) =>
            c.method === "providers.list" &&
            typeof c.input === "object" &&
            c.input !== null &&
            Reflect.get(c.input, "scope")?.directory === "/tmp/gui-proj-a",
        ),
      ).toBe(true)

      // 2. Toggle enabled via Switch
      const agySwitch = [...harness.switches.values()].find((s) => s.label.includes("Antigravity"))
      expect(agySwitch).toBeDefined()
      agySwitch!.onChange?.(false)
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.setEnabled")).toBe(true)

      // 3. Binary path + Apply
      const binInput = harness.textInputs.get("Binary path")
      expect(binInput).toBeDefined()
      binInput!.onInput?.("/opt/bin/agy")
      await harness.flush(10)
      const applyBtn = harness.buttons.get("Apply")
      expect(applyBtn).toBeDefined()
      applyBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.setBinaryPath")).toBe(true)

      // 4. Bridge mode Select
      const bridgeSelect = harness.selects.get("Subagent access")
      expect(bridgeSelect).toBeDefined()
      bridgeSelect!.onChange?.("disabled")
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.setBridgeMode")).toBe(true)

      // 5. Auth flow: Connect (OAuth) -> Complete -> Switch account -> Logout
      const connectBtn = harness.buttons.get("Add / Reconnect") ?? harness.buttons.get("Connect")
      expect(connectBtn).toBeDefined()
      connectBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.auth.start")).toBe(true)

      const codeInput = harness.textInputs.get("Authorization code")
      expect(codeInput).toBeDefined()
      codeInput!.onInput?.("gui-auth-code")
      await harness.flush(10)
      const completeBtn = harness.buttons.get("Complete")
      expect(completeBtn).toBeDefined()
      completeBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.auth.complete")).toBe(true)

      const acctSelect = harness.selects.get("Active account")
      expect(acctSelect).toBeDefined()
      acctSelect!.onChange?.("acc_2")
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.auth.switchAccount")).toBe(true)

      const signOutBtn = harness.buttons.get("Sign out")
      expect(signOutBtn).toBeDefined()
      signOutBtn!.onClick?.()
      await harness.flush(20)
      expect(rpcCalls.some((c) => c.method === "providers.auth.logout")).toBe(false)
      const confirmSignOutBtn = harness.buttons.get("Confirm sign out")
      expect(confirmSignOutBtn).toBeDefined()
      confirmSignOutBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.auth.logout")).toBe(true)

      // 6. Env flow: Add secret variable -> verify secret value never exposed -> Remove variable
      const addVarBtn = harness.buttons.get("Add variable")
      expect(addVarBtn).toBeDefined()
      addVarBtn!.onClick?.()
      await harness.flush(20)

      const varKeyInput = harness.textInputs.get("Variable name")
      const varValInput = harness.textInputs.get("Variable value")
      const secretToggleBtn = harness.iconButtons.get("Toggle secret storage")
      expect(varKeyInput).toBeDefined()
      expect(varValInput).toBeDefined()
      expect(secretToggleBtn).toBeDefined()
      varKeyInput!.onInput?.("GUI_API_SECRET")
      varValInput!.onInput?.("top-secret-gui-token")
      secretToggleBtn!.onClick?.()
      await harness.flush(15)
      const saveVarBtn = harness.buttons.get("Save variable")
      expect(saveVarBtn).toBeDefined()
      saveVarBtn!.onClick?.()
      await harness.flush(30)
      expect(rpcCalls.some((c) => c.method === "providers.env.set")).toBe(true)
      expect(harness.textChunks.join(" ")).not.toContain("top-secret-gui-token")

      const removeVarBtn = harness.iconButtons.get("Remove GUI_API_SECRET")
      expect(removeVarBtn).toBeDefined()
      removeVarBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.env.remove")).toBe(true)

      // 7. Updates: Check updates (toolbar) & Check (per-harness)
      expect(harness.buttons.has("Update all")).toBe(false)
      const checkUpdatesBtn = harness.buttons.get("Check updates")
      expect(checkUpdatesBtn).toBeDefined()
      checkUpdatesBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.checkUpdates")).toBe(true)

      const checkBtn = harness.buttons.get("Check")
      expect(checkBtn).toBeDefined()
      checkBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.filter((c) => c.method === "providers.checkUpdates").length).toBeGreaterThanOrEqual(2)

      // 8. Select GitHub Copilot card -> change Runtime variant ("cli" -> "language-server")
      const copilotCard = harness.findClickableCard("GitHub Copilot")
      expect(copilotCard).toBeDefined()
      copilotCard!()
      await harness.flush(25)
      const variantSelect = harness.selects.get("Runtime variant")
      expect(variantSelect).toBeDefined()
      variantSelect!.onChange?.("language-server")
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.setRuntimeVariant")).toBe(true)

      // 9. Select Devin card -> Apply update
      const devinCard = harness.findClickableCard("Devin")
      expect(devinCard).toBeDefined()
      devinCard!()
      await harness.flush(25)
      const updateBtn = harness.buttons.get("Update")
      expect(updateBtn).toBeDefined()
      updateBtn!.onClick?.()
      await harness.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.update")).toBe(true)
    } finally {
      harness.dispose()
    }
  })

  test("fresh gui-experimental.cjs CJS bundle exports plugin cleanly with zero node:*, zod, or effect externals", async () => {
    const bundlePath = await buildFreshGuiBundle()
    expect(existsSync(bundlePath)).toBe(true)

    const bundleSource = readFileSync(bundlePath, "utf8")
    expect(bundleSource.length).toBeGreaterThan(500)

    const requireMatches = [...bundleSource.matchAll(/require\((["'])([^"']+)\1\)/g)].map((m) => m[2] ?? "")
    expect(requireMatches.some((mod) => mod.startsWith("node:"))).toBe(false)
    expect(requireMatches.some((mod) => mod === "zod" || mod.startsWith("zod/"))).toBe(false)
    expect(requireMatches.some((mod) => mod === "effect" || mod.startsWith("effect/"))).toBe(false)

    // Allowed runtime externals must only be browser/OpenCode host packages (solid-js, @opencode/*).
    for (const mod of requireMatches) {
      expect(
        mod.startsWith("solid-js") || mod.startsWith("@opencode/"),
        `unexpected CJS external in dist/gui-experimental.cjs: ${mod}`,
      ).toBe(true)
    }

    // Smoke-load CJS exports with an explicit host stub loader proving only solid-js + @opencode/* are required.
    const requiredAtRuntime: string[] = []
    const stubRequire = (id: string): unknown => {
      requiredAtRuntime.push(id)
      if (id === "solid-js") {
        return {
          createSignal: <T>(initial: T) => [() => initial, () => {}],
          createEffect: () => {},
          createMemo: <T>(fn: () => T) => fn,
          batch: <T>(fn: () => T) => fn(),
          on: () => () => {},
          onCleanup: () => {},
          Show: () => null,
          For: () => null,
          Switch: () => null,
          Match: () => null,
        }
      }
      if (id === "solid-js/web") {
        return {
          template: () => () => ({}),
          insert: () => {},
          setAttribute: () => {},
          className: () => {},
          style: () => {},
          setStyleProperty: () => {},
          delegateEvents: () => {},
          addEventListener: () => {},
          createComponent: () => ({}),
        }
      }
      if (id === "@opencode/plugin/gui") {
        return {
          SettingsPage: { id: "settings-page" },
          Style: { id: "style" },
          Command: { id: "command" },
          Plugin: {
            define: (def: Record<string, unknown>) => def,
          },
        }
      }
      if (id === "@opencode/plugin/rpc") {
        return {
          Rpc: {
            define: (def: Record<string, unknown>) => def,
          },
        }
      }
      throw new Error(`Disallowed external require at CJS load: ${id}`)
    }
    const cjsModule = loadCjsBundleWithRequire(bundleSource, stubRequire)
    const loaded = cjsModule.exports
    const exportedPlugin: unknown =
      loaded !== null && typeof loaded === "object" && "default" in loaded ? loaded.default : loaded
    expect(exportedPlugin).toBeDefined()
    expect(requiredAtRuntime.every((id) => id.startsWith("solid-js") || id.startsWith("@opencode/"))).toBe(true)
    const setupFn = Reflect.get(exportedPlugin !== null && typeof exportedPlugin === "object" ? exportedPlugin : {}, "setup")
    expect(typeof setupFn).toBe("function")
    if (typeof setupFn === "function") {
      const addedFromBundle: unknown[] = []
      await Reflect.apply(setupFn, exportedPlugin, [{ add: (reg: unknown, item: unknown) => { addedFromBundle.push({ reg, item }); return () => {} } }])
      expect(addedFromBundle.length).toBeGreaterThanOrEqual(1)
    }
  })

  test("provider-ui-format respects authKind first, deterministic nowMs clock, and UI-only supportsFromSourceUi", () => {
    expect(authKindForHarness("antigravity", true)).toBe("oauth-personal")
    expect(authKindForHarness("unknown-custom", true)).toBe("oauth-browser")
    expect(authKindForHarness("unknown-custom", false)).toBe("external")

    expect(authMethodForSummary({ harnessId: "devin", authKind: "api-key" })).toBe("api-key")
    expect(authMethodForSummary({ harnessId: "devin", authKind: "external" })).toBe("external")
    expect(authMethodForSummary({ harnessId: "antigravity", authKind: "api-key" })).toBe("api-key")
    expect(authMethodForSummary({ harnessId: "antigravity", authKind: "command" })).toBe("command")
    expect(authMethodForSummary({ harnessId: "antigravity", authKind: "oauth-personal" })).toBe("oauth-personal")
    expect(authMethodForSummary({ harnessId: "custom", authKind: "oauth-personal" })).toBe("oauth")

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

  test("GUI preserves all in-progress drafts across same-harness/same-scope providers.changed and resets on harness or scopeKey change", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const changedListeners = new Set<(event: ProvidersChangedEvent) => void>()
    const globalProviders = sampleProviders()
    const projectProviders = sampleProviders().map((p) =>
      p.harnessId === "antigravity" ? { ...p, binaryPath: "/proj/bin/agy" } : p,
    )
    const remoteProviders = sampleProviders().map((p) =>
      p.harnessId === "antigravity" ? { ...p, binaryPath: "/remote/bin/agy" } : p,
    )

    const localRpc = createMockStewardRpcClient(
      globalProviders,
      rpcCalls,
      changedListeners,
      (scope) => (scope?.kind === "project" && scope.directory === "/tmp/gui-proj-a" ? projectProviders : globalProviders),
    )
    const remoteRpc = createMockStewardRpcClient(remoteProviders, rpcCalls)

    const harness = await mountGuiBundleHarness({
      servers: [
        {
          id: "srv_local",
          name: "Local OpenCode",
          builtin: true,
          projects: [{ id: "proj_a", canonical: "/tmp/gui-proj-a", name: "GUI Proj A" }],
          rpcClient: localRpc,
        },
        {
          id: "srv_remote",
          name: "Remote OpenCode",
          builtin: false,
          rpcClient: remoteRpc,
        },
      ],
      cleanups,
    })

    try {
      // Populate every draft and form toggle simultaneously on Antigravity (binaryDraft, codeDraft, authMethod, apiKeyDraft, showRenameForm, renameDraft).
      const binInput = harness.textInputs.get("Binary path")
      expect(binInput).toBeDefined()
      expect(binInput!.getValue()).toBe("/usr/local/bin/agy")
      binInput!.onInput?.("/draft/custom/agy")
      expect(binInput!.getValue()).toBe("/draft/custom/agy")

      const connectBtn = harness.buttons.get("Add / Reconnect") ?? harness.buttons.get("Connect")
      expect(connectBtn).toBeDefined()
      connectBtn!.onClick?.()
      await harness.flush(25)
      const codeInput = harness.textInputs.get("Authorization code")
      expect(codeInput).toBeDefined()
      codeInput!.onInput?.("draft-oauth-code-123")
      expect(codeInput!.getValue()).toBe("draft-oauth-code-123")

      const signInSelect = harness.selects.get("Sign-in method")
      expect(signInSelect).toBeDefined()
      signInSelect!.onChange?.("api-key")
      await harness.flush(15)
      const apiKeyInput = harness.textInputs.get("API key")
      expect(apiKeyInput).toBeDefined()
      apiKeyInput!.onInput?.("sk-draft-in-progress")
      expect(apiKeyInput!.getValue()).toBe("sk-draft-in-progress")

      const renameBtn = harness.buttons.get("Rename")
      expect(renameBtn).toBeDefined()
      renameBtn!.onClick?.()
      await harness.flush(15)
      const renameInput = harness.textInputs.get("Account label")
      expect(renameInput).toBeDefined()
      renameInput!.onInput?.("Alice Draft Label")
      expect(renameInput!.getValue()).toBe("Alice Draft Label")

      // Trigger a same-harness, same-scope providers.changed refresh returning brand-new cloned provider objects.
      const listBefore = rpcCalls.filter((c) => c.method === "providers.list").length
      globalProviders[0] = { ...globalProviders[0]!, version: "1.5.24" }
      for (const listener of changedListeners) {
        listener({ scope: { kind: "global" }, harnessId: "antigravity", reason: "update" })
      }
      await harness.flush(40)
      expect(rpcCalls.filter((c) => c.method === "providers.list").length).toBeGreaterThan(listBefore)

      // All in-progress drafts and form visibility MUST survive same-harness/same-scope refresh.
      expect(harness.textInputs.get("Binary path")?.getValue()).toBe("/draft/custom/agy")
      expect(harness.textInputs.get("Authorization code")?.getValue()).toBe("draft-oauth-code-123")
      expect(harness.selects.get("Sign-in method")?.getValue()).toBe("api-key")
      expect(harness.textInputs.get("API key")?.getValue()).toBe("sk-draft-in-progress")
      expect(harness.textInputs.get("Account label")?.getValue()).toBe("Alice Draft Label")

      // Switching Project scope on the SAME harness MUST reset binaryDraft and drafts to the project scope's binaryPath.
      const scopeSelect = harness.selects.get("Project scope")
      expect(scopeSelect).toBeDefined()
      scopeSelect!.onChange?.("/tmp/gui-proj-a")
      await harness.flush(40)
      expect(harness.textInputs.get("Binary path")?.getValue()).toBe("/proj/bin/agy")
      expect(harness.textInputs.get("API key")).toBeUndefined()
      expect(harness.textInputs.get("Account label")).toBeUndefined()

      // Editing binaryDraft in project scope then switching Host server on the SAME harness MUST reset binaryDraft to the remote server's binaryPath.
      harness.textInputs.get("Binary path")?.onInput?.("/draft/proj/agy")
      expect(harness.textInputs.get("Binary path")?.getValue()).toBe("/draft/proj/agy")
      const hostSelect = harness.selects.get("Host server")
      expect(hostSelect).toBeDefined()
      hostSelect!.onChange?.("srv_remote")
      await harness.flush(40)
      expect(harness.textInputs.get("Binary path")?.getValue()).toBe("/remote/bin/agy")

      // Switching harness card to Devin MUST reset binaryDraft to Devin's value ("") and close/clear forms.
      const devinCard = harness.findClickableCard("Devin")
      expect(devinCard).toBeDefined()
      devinCard!()
      await harness.flush(30)
      expect(harness.textInputs.get("Binary path")?.getValue()).toBe("")
      expect(harness.textInputs.get("API key")).toBeUndefined()
    } finally {
      harness.dispose()
    }
  })

  test("GUI clears codeDraft on Complete and Cancel and refuses blank Authorization code onSubmit", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = sampleProviders()
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)
    const harness = await mountGuiBundleHarness({
      servers: [{ id: "srv_local", name: "Local OpenCode", rpcClient }],
      cleanups,
    })

    try {
      const startPendingOAuth = async () => {
        const connectBtn = harness.buttons.get("Add / Reconnect") ?? harness.buttons.get("Connect")
        expect(connectBtn).toBeDefined()
        connectBtn!.onClick?.()
        await harness.flush(25)
      }

      // 1. Blank/whitespace onSubmit MUST be refused with zero providers.auth.complete RPC calls.
      await startPendingOAuth()
      const codeInput1 = harness.textInputs.get("Authorization code")
      expect(codeInput1).toBeDefined()
      codeInput1!.onInput?.("   ")
      codeInput1!.onSubmit?.()
      await harness.flush(25)
      expect(rpcCalls.filter((c) => c.method === "providers.auth.complete").length).toBe(0)

      // 2. Non-blank onSubmit trims code, completes sign-in, and clears codeDraft for any subsequent attempt.
      codeInput1!.onInput?.("  code-via-enter  ")
      codeInput1!.onSubmit?.()
      await harness.flush(30)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.complete",
        input: { harnessId: "antigravity", attemptId: "att_1", codeOrRedirect: "code-via-enter" },
      })

      await startPendingOAuth()
      const codeInput2 = harness.textInputs.get("Authorization code")
      expect(codeInput2).toBeDefined()
      expect(codeInput2!.getValue()).toBe("")

      // 3. Complete button trims code, completes sign-in, and clears codeDraft.
      codeInput2!.onInput?.("  code-via-click  ")
      await harness.flush(10)
      const completeBtn = harness.buttons.get("Complete")
      expect(completeBtn).toBeDefined()
      completeBtn!.onClick?.()
      await harness.flush(30)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.complete",
        input: { harnessId: "antigravity", attemptId: "att_1", codeOrRedirect: "code-via-click" },
      })

      // 4. Cancel clears codeDraft so a subsequent pending sign-in starts with an empty input.
      await startPendingOAuth()
      const codeInput3 = harness.textInputs.get("Authorization code")
      expect(codeInput3).toBeDefined()
      expect(codeInput3!.getValue()).toBe("")
      codeInput3!.onInput?.("stale-secret-code")
      await harness.flush(10)
      const cancelBtn = harness.buttons.get("Cancel")
      expect(cancelBtn).toBeDefined()
      cancelBtn!.onClick?.()
      await harness.flush(30)
      expect(rpcCalls.some((c) => c.method === "providers.auth.cancel")).toBe(true)

      await startPendingOAuth()
      expect(harness.textInputs.get("Authorization code")?.getValue()).toBe("")
    } finally {
      harness.dispose()
    }
  })

  test("GUI displays OpenCode /connect vs Steward local badges, guards /connect mutations, scopes Steward-local logout, and omits banned copy", async () => {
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
    ]
    const rpcClient = createMockStewardRpcClient(providers, rpcCalls)
    const harness = await mountGuiBundleHarness({
      servers: [{ id: "srv_local", name: "Local OpenCode", rpcClient }],
      cleanups,
    })

    try {
      // Active account is opencode-connect: badge & guidance visible, Rename & Sign out disabled and guarded, zero banned copy.
      const combinedText = harness.textChunks.join(" ")
      expect(combinedText).toContain("OpenCode /connect")
      expect(combinedText).not.toContain("ACP lane")
      expect(combinedText).not.toContain("separate from OpenCode native")
      expect(harness.addedCss.join("\n")).not.toContain("sacp-lane-note")

      const acctSelect = harness.selects.get("Active account")
      expect(acctSelect).toBeDefined()
      const optLabels = acctSelect!.getOptions().map((o) => o.label)
      expect(optLabels.some((l) => l.includes("OpenCode /connect"))).toBe(true)
      expect(optLabels.some((l) => l.includes("Steward local"))).toBe(true)

      const renameBtn = harness.buttons.get("Rename")
      const signOutBtn = harness.buttons.get("Sign out")
      expect(renameBtn?.isDisabled()).toBe(true)
      expect(signOutBtn?.isDisabled()).toBe(true)
      signOutBtn?.onClick?.()
      await harness.flush(20)
      expect(rpcCalls.some((c) => c.method === "providers.auth.logout")).toBe(false)

      // Switch to sibling Steward-local account: Rename & Sign out enable, and both operate only on acc_local leaving /connect intact.
      acctSelect!.onChange?.("acc_local")
      await harness.flush(30)
      expect(harness.textChunks.join(" ")).toContain("Steward local")
      expect(harness.buttons.get("Rename")?.isDisabled()).toBe(false)
      expect(harness.buttons.get("Sign out")?.isDisabled()).toBe(false)

      harness.buttons.get("Rename")?.onClick?.()
      await harness.flush(15)
      harness.textInputs.get("Account label")?.onInput?.("Bob Local Renamed")
      await harness.flush(10)
      harness.buttons.get("Save name")?.onClick?.()
      await harness.flush(30)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.renameAccount",
        input: { harnessId: "antigravity", accountId: "acc_local", label: "Bob Local Renamed" },
      })

      harness.buttons.get("Sign out")?.onClick?.()
      await harness.flush(20)
      expect(rpcCalls.some((c) => c.method === "providers.auth.logout")).toBe(false)
      harness.buttons.get("Confirm sign out")?.onClick?.()
      await harness.flush(30)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.logout",
        input: { harnessId: "antigravity", accountId: "acc_local" },
      })
      expect(providers[0]!.accounts.map((a) => a.accountId)).toEqual(["acc_connect"])
    } finally {
      harness.dispose()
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

    // 2. GUI ProvidersRuntimeSection rendered assertions for runtimeVariantLabels, fallback labels, and Catalog discovery.
    const guiRpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const guiProviders: ProviderSummaryView[] = [
      {
        ...base[2]!,
        discovery: {
          outcome: "auth-required",
          attemptedAt: "2026-12-07T10:00:00.000Z",
          detail: "run copilot auth login",
        },
      },
      {
        harnessId: "custom-acp",
        providerId: "custom-acp",
        displayName: "Custom ACP",
        enabled: true,
        version: "1.0.0",
        runtimeVariant: "cli",
        binaryPath: "/usr/local/bin/custom-acp",
        detectedBinaryPath: "/usr/local/bin/custom-acp",
        bridgeMode: true,
        authKind: "external",
        authStatus: "external",
        accounts: [],
        env: [],
        updateState: { status: "idle" },
        discovery: {
          outcome: "observed",
          attemptedAt: "2026-12-07T10:00:00.000Z",
          observedAt: "2026-12-07T10:00:00.000Z",
        },
      },
    ]
    const guiRpc = createMockStewardRpcClient(guiProviders, guiRpcCalls)
    const harness = await mountGuiBundleHarness({
      servers: [{ id: "srv_local", name: "Local OpenCode", rpcClient: guiRpc }],
      cleanups,
    })

    try {
      const copilotText = harness.textChunks.join(" ")
      expect(copilotText).toContain("Choose CLI (@github/copilot --acp) or Language Server (copilot-language-server --acp).")
      expect(copilotText).toContain("Catalog discovery")
      expect(copilotText).toContain("auth-required — run copilot auth login")

      const variantSelect = harness.selects.get("Runtime variant")
      expect(variantSelect).toBeDefined()
      expect(variantSelect!.getOptions()).toEqual([
        { value: "cli", label: "Copilot CLI (@github/copilot --acp)" },
        { value: "language-server", label: "Copilot Language Server (copilot-language-server --acp)" },
      ])
      variantSelect!.onChange?.("language-server")
      await harness.flush(30)
      expect(guiRpcCalls).toContainEqual({
        method: "providers.setRuntimeVariant",
        input: { scope: { kind: "global" }, harnessId: "github-copilot", runtimeVariant: "language-server" },
      })

      // Switching to a provider without custom runtimeVariantLabels uses fallback description and CLI / Language Server labels.
      const customCard = harness.findClickableCard("Custom ACP")
      expect(customCard).toBeDefined()
      customCard!()
      await harness.flush(30)
      expect(harness.textChunks.join(" ")).toContain("Select the harness runtime backend.")
      expect(harness.selects.get("Runtime variant")?.getOptions()).toEqual([
        { value: "cli", label: "CLI" },
        { value: "language-server", label: "Language Server" },
      ])
    } finally {
      harness.dispose()
    }
  })
})
