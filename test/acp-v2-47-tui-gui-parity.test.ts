import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testRender, useRenderer } from "@opentui/solid"
import { buildGuiBundle } from "../scripts/build-npm"
import { createProductionUpdatePort, registerStewardProviderRpc, type StewardProviderRpcDeps } from "../src/delegation/provider-rpc"
import { setupDelegation } from "../src/delegation/server"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import { createGranularDenyKvStore } from "../src/opencode/granular-deny-kv"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import {
  STEWARD_PROVIDER_RPC,
  type ProviderPermissionDenyView,
  type ProviderScope,
  type ProviderSummaryView,
} from "../src/protocol/provider-rpc"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import tuiPlugin from "../tui"
import { createTestContext } from "./support/context"
import { frame, tick, untilFrame } from "./support/drive"
import { FAKE_BIN } from "./support/engine"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const ROOT = join(import.meta.dir, "..")

type AcpBinaryProvenance = StewardProviderRpcDeps["acpBinary"][string]
type StewardRpcMethod = keyof typeof STEWARD_PROVIDER_RPC.methods

const tempDirs: string[] = []
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const makeBinaryProvenance = (binPath: string): AcpBinaryProvenance => {
  const resolved = realPathOf(binPath)
  return { path: resolved, version: "1.0.0", source: "options", identity: readArtifactIdentity(resolved) }
}

const validateStandard = async (
  schema: {
    readonly "~standard": {
      readonly validate: (value: unknown) =>
        | { readonly value?: unknown; readonly issues?: ReadonlyArray<{ readonly message: string }> }
        | Promise<{ readonly value?: unknown; readonly issues?: ReadonlyArray<{ readonly message: string }> }>
    }
  },
  value: unknown,
  label: string,
): Promise<unknown> => {
  const result = await schema["~standard"].validate(value)
  if ("issues" in result && result.issues !== undefined && result.issues.length > 0) {
    throw new Error(`${label} schema validation failed: ${result.issues.map((i) => i.message).join("; ")}`)
  }
  return "value" in result ? result.value : value
}

const invokeRpc = async (
  host: ReturnType<typeof pluginHostDouble>,
  method: StewardRpcMethod,
  input: unknown,
): Promise<unknown> => {
  const spec = STEWARD_PROVIDER_RPC.methods[method]
  const validatedInput = await validateStandard(spec.input, input, `${method}.input`)
  const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
  if (reg === undefined) throw new Error("STEWARD_PROVIDER_RPC not registered")
  const handler = reg.handlers[method]
  if (handler === undefined) throw new Error(`Missing RPC handler: ${method}`)
  const controller = new AbortController()
  const rawOutput = await handler(validatedInput, {
    signal: controller.signal,
    error: (code: string, message: string, data?: unknown) => {
      const detailCode = isRecord(data) && typeof data["code"] === "string" ? ` [${data["code"]}]` : ""
      throw new Error(`${code}${detailCode}: ${message}`)
    },
  })
  return await validateStandard(spec.output, rawOutput, `${method}.output`)
}

const guiTempDirs: string[] = []
const buildFreshGuiBundle = async (): Promise<string> => {
  const outDir = mkdtempSync(join(tmpdir(), "steward-gui-acp47-"))
  guiTempDirs.push(outDir)
  return await buildGuiBundle({
    rootDir: ROOT,
    outdir: outDir,
    naming: "gui-experimental.cjs",
  })
}

const loadCjsBundleWithRequire = (
  bundleSource: string,
  customRequire: (id: string) => unknown,
): { exports: unknown } => {
  const loadDir = mkdtempSync(join(tmpdir(), "steward-gui-load47-"))
  try {
    const wrapperPath = join(loadDir, "load-gui.cjs")
    writeFileSync(wrapperPath, `module.exports = function(exports, require, module) {\n${bundleSource}\n};\n`, "utf8")
    const load: unknown = createRequire(wrapperPath)(wrapperPath)
    if (typeof load !== "function") throw new Error("GUI bundle loader is not callable")
    const cjsMod: { exports: unknown } = { exports: {} }
    Reflect.apply(load, undefined, [cjsMod.exports, customRequire, cjsMod])
    return cjsMod
  } finally {
    rmSync(loadDir, { recursive: true, force: true })
  }
}

interface LiveGuiButton {
  readonly text: string
  readonly getText: () => string
  readonly isDisabled: () => boolean
  readonly onClick?: () => void
}
interface LiveGuiIconButton {
  readonly label: string
  readonly isPressed: () => boolean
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
  readonly getType: () => string
  readonly onInput?: (value: string) => void
  readonly onSubmit?: () => void
}

interface MockDomNode {
  tag: string
  text?: string
  children: MockDomNode[]
  parent?: MockDomNode
  $$click?: (ev?: { stopPropagation?: () => void }) => void
  readonly firstChild: MockDomNode | null
  readonly nextSibling: MockDomNode | null
}

const mountGuiPage = async (options: {
  readonly rpcClient: Record<string, unknown>
  readonly projects?: ReadonlyArray<{ readonly id: string; readonly canonical: string; readonly name: string }>
  readonly target?: string
  readonly cleanups: Array<() => void>
}) => {
  const localRequire = createRequire(import.meta.url)
  const clientSolid: Record<string, unknown> = localRequire(join(ROOT, "node_modules", "solid-js", "dist", "solid.cjs"))
  const createRootFn = Reflect.get(clientSolid, "createRoot")
  const createSignalFn = Reflect.get(clientSolid, "createSignal")
  const createRenderEffectFn = Reflect.get(clientSolid, "createRenderEffect")
  const createMemoFn = Reflect.get(clientSolid, "createMemo")
  const untrackFn = Reflect.get(clientSolid, "untrack")
  const onCleanupFn = Reflect.get(clientSolid, "onCleanup")

  const buttons = new Map<string, LiveGuiButton>()
  const iconButtons = new Map<string, LiveGuiIconButton>()
  const selects = new Map<string, LiveGuiSelect>()
  const textInputs = new Map<string, LiveGuiTextInput>()
  const textChunks: string[] = []
  const allNodes: MockDomNode[] = []
  const addedEntries: Array<{ readonly key: unknown; readonly entry: Record<string, unknown> }> = []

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
      Reflect.apply(onCleanupFn, undefined, [() => { if (map.get(key) === entry) map.delete(key) }])
    }
  }

  const makeDomNode = (tag: string, text?: string): MockDomNode => {
    const node: MockDomNode = {
      tag,
      ...(text === undefined ? {} : { text }),
      children: [],
      get firstChild() { return this.children[0] ?? null },
      get nextSibling() {
        if (!this.parent) return null
        const idx = this.parent.children.indexOf(this)
        return idx >= 0 ? (this.parent.children[idx + 1] ?? null) : null
      },
    }
    allNodes.push(node)
    return node
  }

  const parseHtmlTemplate = (html: string): MockDomNode => {
    const root = makeDomNode("fragment")
    const stack: MockDomNode[] = [root]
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

  const cloneDomTree = (src: MockDomNode): MockDomNode => {
    const copy = makeDomNode(src.tag, src.text)
    for (const child of src.children) {
      const c = cloneDomTree(child)
      c.parent = copy
      copy.children.push(c)
    }
    return copy
  }

  const nodeText = (node: MockDomNode): string =>
    node.text !== undefined ? node.text : node.children.map(nodeText).join(" ")

  const isMockDomNode = (v: unknown): v is MockDomNode =>
    typeof v === "object" && v !== null && "tag" in v && "children" in v && Array.isArray(Reflect.get(v, "children"))

  const mountReactiveValue = (parent: MockDomNode | undefined, value: unknown): void => {
    if (value === null || value === undefined || typeof value === "boolean") return
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value)
      textChunks.push(text)
      if (parent) {
        const tn = makeDomNode("#text", text)
        tn.parent = parent
        parent.children.push(tn)
      }
      return
    }
    if (typeof value === "function" && typeof createRenderEffectFn === "function") {
      Reflect.apply(createRenderEffectFn, undefined, [() => { mountReactiveValue(parent, Reflect.apply(value, undefined, [])) }])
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
    template: (html: string) => { const bp = parseHtmlTemplate(html); return () => cloneDomTree(bp) },
    createComponent: (comp: (p: Record<string, unknown>) => unknown, props: Record<string, unknown>) =>
      typeof untrackFn === "function" ? Reflect.apply(untrackFn, undefined, [() => comp(props)]) : comp(props),
    insert: (parent: MockDomNode, accessor: unknown) => { mountReactiveValue(parent, accessor) },
    memo: (fn: () => unknown) => typeof createMemoFn === "function" ? Reflect.apply(createMemoFn, undefined, [fn]) : fn,
    effect: (fn: (prev: unknown) => unknown, init?: unknown) => {
      if (typeof createRenderEffectFn === "function") Reflect.apply(createRenderEffectFn, undefined, [fn, init])
    },
    setStyleProperty: () => {},
    setAttribute: () => {},
    className: () => {},
    delegateEvents: () => {},
    addEventListener: () => {},
  }

  const uiMock = {
    SettingsLayout: (p: Record<string, unknown>) => [p["actions"], p["children"]],
    SettingsSection: (p: Record<string, unknown>) => [p["title"], p["children"], p["footer"]],
    SettingsRow: (p: Record<string, unknown>) => [p["title"], p["description"], p["children"]],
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
        getText: () => flattenText(p["children"]).trim(),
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
        isPressed: () => Boolean(p["pressed"]),
        onClick: onClick ? () => Reflect.apply(onClick, undefined, []) : undefined,
      })
      return null
    },
    Switch: () => null,
    TextInput: (p: Record<string, unknown>) => {
      const label = String(p["label"] ?? "")
      const onInput = typeof p["onInput"] === "function" ? p["onInput"] : undefined
      const onSubmit = typeof p["onSubmit"] === "function" ? p["onSubmit"] : undefined
      registerControl(textInputs, label, {
        label,
        getValue: () => String(p["value"] ?? ""),
        getType: () => String(p["type"] ?? "text"),
        onInput: onInput ? (v) => Reflect.apply(onInput, undefined, [v]) : undefined,
        onSubmit: onSubmit ? () => Reflect.apply(onSubmit, undefined, []) : undefined,
      })
      return null
    },
    Loader: () => null,
    Icon: () => null,
    Tooltip: (p: Record<string, unknown>) => p["children"],
  }

  const serverRef = {
    id: "srv_local",
    name: "Local OpenCode",
    url: "http://127.0.0.1:4096",
    local: true,
    builtin: true,
    compatible: true,
    connected: true,
    data: {
      project: {
        list: () => (options.projects ?? []).map((proj) => ({
          id: proj.id, canonical: proj.canonical, name: proj.name, time: { created: 0, updated: 0 }, sandboxes: [],
        })),
      },
    },
    client: {
      rpc: (def: { readonly id: string }) => {
        expect(def.id).toBe(STEWARD_PROVIDER_RPC.id)
        return options.rpcClient
      },
    },
  }

  const guiCtx: Record<string, unknown> = {
    id: "hivemind-steward-oc-devin",
    add: (key: unknown, entry: Record<string, unknown> | string) => {
      addedEntries.push({ key, entry: typeof entry === "string" ? { css: entry } : entry })
      return () => {}
    },
    layout: { settings: () => {} },
    toast: { show: () => ({ update: () => {}, close: () => {} }) },
    system: { openExternal: () => {}, copy: async () => {} },
    ui: uiMock,
    servers: { list: () => [serverRef.id], get: (id: string) => (id === serverRef.id ? serverRef : undefined) },
  }

  const bundlePath = await buildFreshGuiBundle()
  const bundleSource = readFileSync(bundlePath, "utf8")
  const cjsMod = loadCjsBundleWithRequire(bundleSource, (id) => {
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
    throw new Error(`Unexpected external: ${id}`)
  })
  const loaded = cjsMod.exports
  const pluginObj = isRecord(loaded) && "default" in loaded ? loaded["default"] : loaded
  const setupFn = isRecord(pluginObj) ? pluginObj["setup"] : undefined
  expect(typeof setupFn).toBe("function")
  if (typeof setupFn === "function") await Reflect.apply(setupFn, pluginObj, [guiCtx])

  const pageEntry = addedEntries.find((item) => item.entry["id"] === "steward-acp-harnesses")?.entry
  expect(pageEntry).toBeDefined()
  const renderFn = pageEntry!["render"]
  expect(typeof renderFn).toBe("function")

  let disposeRoot: (() => void) | undefined
  let setTarget: (next: string | undefined) => void = () => {}
  if (typeof createRootFn === "function" && typeof renderFn === "function") {
    Reflect.apply(createRootFn, undefined, [
      (d: () => void) => {
        disposeRoot = d
        options.cleanups.push(d)
        let getTarget: () => string | undefined = () => options.target
        if (typeof createSignalFn === "function") {
          const pair: unknown = Reflect.apply(createSignalFn, undefined, [options.target])
          if (Array.isArray(pair) && typeof pair[0] === "function" && typeof pair[1] === "function") {
            const read = pair[0]
            const write = pair[1]
            getTarget = () => {
              const value: unknown = Reflect.apply(read, undefined, [])
              return typeof value === "string" ? value : undefined
            }
            setTarget = (next) => {
              Reflect.apply(write, undefined, [() => next])
            }
          }
        }
        const renderInput = {
          get target() {
            return getTarget()
          },
        }
        const tree = Reflect.apply(renderFn, pageEntry, [renderInput])
        mountReactiveValue(makeDomNode("root"), tree)
      },
    ])
  }

  const flush = async (ms = 25) => { await new Promise((r) => setTimeout(r, ms)) }
  await flush(45)

  const findClickableCard = (name: string): (() => void) | undefined => {
    for (let i = allNodes.length - 1; i >= 0; i -= 1) {
      const node = allNodes[i]!
      if (typeof node.$$click === "function" && nodeText(node).includes(name)) {
        return () => node.$$click?.({ stopPropagation: () => {} })
      }
    }
    return undefined
  }

  const findButton = (label: string): LiveGuiButton | undefined => {
    for (const btn of buttons.values()) {
      if (btn.getText() === label) return btn
    }
    return undefined
  }

  return {
    buttons,
    findButton,
    iconButtons,
    selects,
    textInputs,
    textChunks,
    findClickableCard,
    setTarget,
    flush,
    dispose: () => { disposeRoot?.() },
  }
}

const makeProvidersFixture = (): ProviderSummaryView[] => [
  {
    harnessId: "antigravity",
    providerId: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    version: "1.5.26",
    binaryPath: "/usr/local/bin/agy",
    detectedBinaryPath: "/usr/local/bin/agy",
    bridgeMode: "same-provider",
    authKind: "oauth-personal",
    authStatus: "signed-in",
    accounts: [
      { accountId: "acc_connect", label: "alice@connect.example", active: true, recordedAt: "2026-12-10T00:00:00Z", ownership: "opencode-connect" },
      { accountId: "acc_local", label: "bob@local.example", active: false, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" },
    ],
    env: [],
    updateState: { status: "available", availableVersion: "1.5.27" },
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
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "available", availableVersion: "3000.16.17" },
  },
  {
    harnessId: "claude-acp",
    providerId: "claude-acp",
    displayName: "Claude Agent ACP",
    enabled: true,
    version: "0.115.0",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/claude-agent-acp",
    bridgeMode: true,
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "available", availableVersion: "0.116.0" },
  },
  {
    harnessId: "github-copilot",
    providerId: "github-copilot-acp",
    displayName: "GitHub Copilot",
    enabled: true,
    version: "1.0.122",
    runtimeVariant: "cli",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/copilot",
    bridgeMode: "same-provider",
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "idle" },
  },
]

describe("ACP-V2-47: Production TUI & Desktop GUI parity, unwired-action gating & scoped denies", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  afterAll(() => {
    for (const dir of guiTempDirs.splice(0)) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    }
  })

  test("1. Unwired capability flags (B-05): default server.ts reports all unwired; wired registry/manifest reports truthful per-harness flags", async () => {
    const dir = makeTempDir("acp47-cap-default-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const dispose = await setupDelegation(host.context)
    try {
      const listed = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      expect(isRecord(listed)).toBe(true)
      const caps = isRecord(listed) && isRecord(listed["capabilities"]) ? listed["capabilities"] : undefined
      expect(caps).toEqual({
        canAddHarness: false,
        canApplyUpdate: false,
        canUpdateFromSource: false,
      })
      const providers = isRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isRecord) : []
      expect(providers.length).toBeGreaterThan(0)
      for (const p of providers) {
        expect(p["canApplyUpdate"]).toBe(false)
        expect(p["canUpdateFromSource"]).toBe(false)
      }
    } finally {
      await dispose()
    }

    // Wired registryPort + resolveExpectedSha256 exposes truthful capabilities (fromSource only for open-source adapters).
    const wiredDir = makeTempDir("acp47-cap-wired-")
    const wiredStorage = hostStorage()
    const wiredHost = pluginHostDouble({ storage: wiredStorage, directory: wiredDir })
    const osEnv = { platform: process.platform, arch: process.arch, env: process.env, homedir: wiredDir }
    const settingsStore = createProviderSettingsStore({ storage: wiredStorage, secretStore: createMemorySecretStore(), osEnv })
    const profiles: readonly HarnessProfile[] = [antigravityProfile, devinProfile, claudeAcpProfile, githubCopilotProfile]
    const oauth = createOAuthIntegrationController({
      profiles, storage: wiredStorage, settingsStore, cwd: wiredDir, accountsRoot: join(wiredDir, "accounts"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const prov = makeBinaryProvenance(FAKE_BIN)
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      antigravity: prov, devin: prov, "claude-acp": prov, "github-copilot": prov,
    }
    const reg = await registerStewardProviderRpc({
      rpc: wiredHost.context.rpc,
      hostLabel: "wired-host",
      cwd: wiredDir,
      profiles,
      settingsStore,
      oauth,
      storage: wiredStorage,
      acpBinary,
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      registryPort: { verifyRegistryEntry: async () => ({ binaryPath: FAKE_BIN }) },
      updatePort: createProductionUpdatePort({
        acpBinary, profiles, settingsStore, osEnv,
        resolveExpectedSha256: async () => "a".repeat(64),
      }),
    })
    try {
      const listed = await invokeRpc(wiredHost, "providers.list", { scope: { kind: "global" } })
      const caps = isRecord(listed) && isRecord(listed["capabilities"]) ? listed["capabilities"] : undefined
      expect(caps).toEqual({
        canAddHarness: true,
        canApplyUpdate: true,
        canUpdateFromSource: true,
      })
      const list = isRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isRecord) : []
      expect(list.find((p) => p["harnessId"] === "claude-acp")?.["canUpdateFromSource"]).toBe(true)
      expect(list.find((p) => p["harnessId"] === "devin")?.["canUpdateFromSource"]).toBe(false)
      expect(list.find((p) => p["harnessId"] === "antigravity")?.["canUpdateFromSource"]).toBe(false)
      expect(list.find((p) => p["harnessId"] === "github-copilot")?.["canUpdateFromSource"]).toBe(false)
      for (const p of list) expect(p["canApplyUpdate"]).toBe(true)
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("1c. providers.update enforces UpdatePort capability flags (canApplyUpdate: false -> update-unverified; canUpdateFromSource: false -> from-source-refused)", async () => {
    const dir = makeTempDir("acp47-update-cap-guard-")
    const osEnv = { platform: process.platform, arch: process.arch, env: process.env, homedir: dir }
    const profiles: readonly HarnessProfile[] = [claudeAcpProfile]
    const prov = makeBinaryProvenance(FAKE_BIN)

    // Case 1: UpdatePort declares canApplyUpdate: false even when applyUpdate function is present.
    let disabledApplyCalls = 0
    const storageA = hostStorage()
    const hostA = pluginHostDouble({ storage: storageA, directory: dir })
    const settingsA = createProviderSettingsStore({ storage: storageA, secretStore: createMemorySecretStore(), osEnv })
    const oauthA = createOAuthIntegrationController({
      profiles, storage: storageA, settingsStore: settingsA, cwd: dir, accountsRoot: join(dir, "accounts-a"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const regA = await registerStewardProviderRpc({
      rpc: hostA.context.rpc,
      hostLabel: "cap-guard-a",
      cwd: dir,
      profiles,
      settingsStore: settingsA,
      oauth: oauthA,
      storage: storageA,
      acpBinary: { "claude-acp": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      updatePort: {
        canApplyUpdate: false,
        canUpdateFromSource: false,
        applyUpdate: async () => {
          disabledApplyCalls += 1
          return { version: "9.9.9", state: { status: "idle" } }
        },
      },
    })
    try {
      await expect(invokeRpc(hostA, "providers.update", { harnessId: "claude-acp" })).rejects.toThrow(/update-unverified/)
      await expect(invokeRpc(hostA, "providers.update", { harnessId: "claude-acp", fromSource: true })).rejects.toThrow(/update-unverified/)
      expect(disabledApplyCalls).toBe(0)
    } finally {
      await regA.dispose()
      await oauthA.dispose()
    }

    // Case 2: UpdatePort declares canApplyUpdate: true, canUpdateFromSource: false.
    let binaryOnlyApplyCalls = 0
    const storageB = hostStorage()
    const hostB = pluginHostDouble({ storage: storageB, directory: dir })
    const settingsB = createProviderSettingsStore({ storage: storageB, secretStore: createMemorySecretStore(), osEnv })
    const oauthB = createOAuthIntegrationController({
      profiles, storage: storageB, settingsStore: settingsB, cwd: dir, accountsRoot: join(dir, "accounts-b"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const regB = await registerStewardProviderRpc({
      rpc: hostB.context.rpc,
      hostLabel: "cap-guard-b",
      cwd: dir,
      profiles,
      settingsStore: settingsB,
      oauth: oauthB,
      storage: storageB,
      acpBinary: { "claude-acp": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      updatePort: {
        canApplyUpdate: true,
        canUpdateFromSource: false,
        applyUpdate: async () => {
          binaryOnlyApplyCalls += 1
          return { version: "1.2.3", state: { status: "idle", message: "Updated binary" } }
        },
      },
    })
    try {
      await expect(invokeRpc(hostB, "providers.update", { harnessId: "claude-acp", fromSource: true })).rejects.toThrow(/from-source-refused/)
      expect(binaryOnlyApplyCalls).toBe(0)
      const ok = await invokeRpc(hostB, "providers.update", { harnessId: "claude-acp", fromSource: false })
      expect(isRecord(ok) ? ok["version"] : undefined).toBe("1.2.3")
      expect(binaryOnlyApplyCalls).toBe(1)
    } finally {
      await regB.dispose()
      await oauthB.dispose()
    }
  })

  test("1b. Unwired TUI and GUI hide Add harness / Update / From source and block unwired RPC invocations while keeping Check updates live", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = makeProvidersFixture().map((p) => ({
      ...p,
      canApplyUpdate: false,
      canUpdateFromSource: false,
    }))
    const unwiredRpc = {
      "providers.list": async (input: unknown) => {
        rpcCalls.push({ method: "providers.list", input })
        return {
          hostLabel: "prod-host",
          lastCheckedAt: null,
          providers,
          capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
        }
      },
      "providers.checkUpdates": async (input: unknown) => {
        rpcCalls.push({ method: "providers.checkUpdates", input })
        return { checkedAt: "2026-12-13T12:00:00Z", updates: {} }
      },
      "providers.update": async (input: unknown) => {
        rpcCalls.push({ method: "providers.update", input })
        throw new Error("CS-SEC-03: must never be invoked when unwired")
      },
      "providers.add": async (input: unknown) => {
        rpcCalls.push({ method: "providers.add", input })
        throw new Error("CS-SEC-03: must never be invoked when unwired")
      },
      "providers.permissions.listDenies": async (input: unknown) => {
        rpcCalls.push({ method: "providers.permissions.listDenies", input })
        return { denies: [] }
      },
      events: { on: () => () => {} },
    }

    // TUI check
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-unwired", {
          client: { rpc: () => unwiredRpc },
          promptAnswer: () => "should-not-prompt",
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })

    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      const f0 = await untilFrame(rendered, (f) => f.includes("Antigravity") && f.includes("Claude Agent ACP"))
      expect(f0).not.toContain("+ Add harness [n]")
      expect(f0).not.toContain("U update")
      expect(f0).not.toContain("f src")
      expect(f0).not.toContain("n add")
      expect(f0).toContain("u check")

      // Navigate to Claude Agent ACP and press n, shift+u, f -> zero add/update calls!
      rendered.mockInput.pressArrow("down")
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      rendered.mockInput.pressKey("n")
      rendered.mockInput.pressKey("u", { shift: true })
      rendered.mockInput.pressKey("f")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.add")).toBe(false)
      expect(rpcCalls.some((c) => c.method === "providers.update")).toBe(false)

      // Check updates ('u') still works.
      rendered.mockInput.pressKey("u")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.checkUpdates")).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }

    // GUI check: select Claude Agent ACP (updateState: available + open-source)
    const guiCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const guiUnwiredRpc = {
      ...unwiredRpc,
      "providers.checkUpdates": async (input: unknown) => {
        guiCalls.push({ method: "providers.checkUpdates", input })
        return { checkedAt: "2026-12-13T12:00:00Z", updates: {} }
      },
      "providers.update": async (input: unknown) => {
        guiCalls.push({ method: "providers.update", input })
        throw new Error("CS-SEC-03: must never be called")
      },
      "providers.add": async (input: unknown) => {
        guiCalls.push({ method: "providers.add", input })
        throw new Error("CS-SEC-03: must never be called")
      },
    }
    const gui = await mountGuiPage({ rpcClient: guiUnwiredRpc, target: "claude-acp", cleanups })
    try {
      expect(gui.iconButtons.has("Add harness")).toBe(false)
      expect(gui.buttons.has("Add harness")).toBe(false)
      expect(gui.buttons.has("Update")).toBe(false)
      expect(gui.buttons.has("From source")).toBe(false)
      expect(gui.buttons.has("Check updates")).toBe(true)
      expect(gui.buttons.has("Check")).toBe(true)
      gui.buttons.get("Check")?.onClick?.()
      await gui.flush(30)
      expect(guiCalls.some((c) => c.method === "providers.checkUpdates")).toBe(true)
      expect(guiCalls.some((c) => c.method === "providers.update")).toBe(false)
      expect(guiCalls.some((c) => c.method === "providers.add")).toBe(false)
    } finally {
      gui.dispose()
    }
  })

  test("2. TUI Antigravity auth UX prompts for label + isolation, offers external CLI option, and renders PendingTuiAuth.copyCommand explicitly", async () => {
    const authStartCalls: Array<Record<string, unknown>> = []
    const providers = [makeProvidersFixture()[0]!]
    const mockRpc = {
      "providers.list": async () => ({
        hostLabel: "local",
        lastCheckedAt: null,
        providers,
        capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
      }),
      "providers.auth.start": async (input: Record<string, unknown>) => {
        authStartCalls.push(input)
        if (input["methodId"] === "external") {
          return {
            attemptId: "att_ext_1",
            harnessId: "antigravity",
            mode: "external" as const,
            status: "pending" as const,
            instructions: "Complete external CLI login in your terminal, then press Complete.",
            copyCommand: "GEMINI_HOME=/tmp/iso-agy agy acp --login",
          }
        }
        return {
          attemptId: "att_oauth_1",
          harnessId: "antigravity",
          mode: "code" as const,
          status: "pending" as const,
          url: "https://accounts.google.com/o/oauth2/v2/auth?example=1",
          instructions: "Paste authorization code",
        }
      },
      "providers.auth.cancel": async () => ({ harnessId: "antigravity", cancelled: true }),
      "providers.permissions.listDenies": async () => ({ denies: [] }),
      events: { on: () => () => {} },
    }

    const promptQueue: string[] = ["Work Google", "External CLI Slot"]
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-agy-auth", {
          client: { rpc: () => mockRpc },
          promptAnswer: () => promptQueue.shift() ?? "",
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

    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      await untilFrame(rendered, (f) => f.includes("Runtime · Antigravity"))

      // 1. OAuth sign-in on Antigravity shows consolidated Google account label + prompts for label & isolation mode.
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      const authMenu = await pickSelect("Google account (Personal or Enterprise)")
      expect(authMenu.options.some((o) => o.title.includes("Manual / External CLI"))).toBe(true)
      expect(authMenu.options.some((o) => o.title.includes("Set harness API key"))).toBe(true)
      await pickSelect("Isolated per-account directory")
      await tick(rendered, 40)

      expect(authStartCalls[0]).toMatchObject({
        harnessId: "antigravity",
        methodId: "oauth-personal",
        label: "Work Google",
        isolatedProfile: true,
      })

      // 2. External CLI sign-in on Antigravity prompts for label & isolation mode, and renders copyCommand explicitly even when instructions omit it!
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Manual / External CLI")
      await pickSelect("Shared global CLI profile")
      await tick(rendered, 40)

      expect(authStartCalls[1]).toMatchObject({
        harnessId: "antigravity",
        methodId: "external",
        label: "External CLI Slot",
        isolatedProfile: false,
      })
      const renderedFrame = frame(rendered)
      expect(renderedFrame).toContain("GEMINI_HOME=/tmp/iso-agy agy acp --login")
    } finally {
      rendered.renderer.destroy()
    }
  })

  test("3. Desktop GUI parity: props.target deep-linking, env draft reset on scopeKey change, Sign-Out confirmation, and renaming non-active local accounts", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = makeProvidersFixture()
    const mockRpc = {
      "providers.list": async (input: unknown) => {
        rpcCalls.push({ method: "providers.list", input })
        return {
          hostLabel: "local-gui",
          lastCheckedAt: null,
          providers: providers.map((p) => ({ ...p, accounts: p.accounts.map((a) => ({ ...a })), env: p.env.map((e) => ({ ...e })) })),
          capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
        }
      },
      "providers.auth.renameAccount": async (input: { readonly harnessId: string; readonly accountId: string; readonly label: string }) => {
        rpcCalls.push({ method: "providers.auth.renameAccount", input })
        const idx = providers.findIndex((entry) => entry.harnessId === input.harnessId)
        const p = providers[idx]!
        const target = p.accounts.find((a) => a.accountId === input.accountId)!
        const renamed = { ...target, label: input.label }
        providers[idx] = { ...p, accounts: p.accounts.map((a) => (a.accountId === input.accountId ? renamed : a)) }
        return { harnessId: input.harnessId, account: renamed }
      },
      "providers.auth.logout": async (input: { readonly harnessId: string; readonly accountId?: string }) => {
        rpcCalls.push({ method: "providers.auth.logout", input })
        const idx = providers.findIndex((entry) => entry.harnessId === input.harnessId)
        const p = providers[idx]!
        providers[idx] = { ...p, accounts: p.accounts.filter((a) => a.accountId !== input.accountId) }
        return { harnessId: input.harnessId, signedOut: true }
      },
      "providers.permissions.listDenies": async () => ({ denies: [] }),
      events: { on: () => () => {} },
    }

    // 3a. Deep-link by providerId ("github-copilot-acp" -> selects GitHub Copilot!)
    const targetGui = await mountGuiPage({
      rpcClient: mockRpc,
      target: "github-copilot-acp",
      cleanups,
    })
    try {
      expect(targetGui.selects.has("Runtime variant")).toBe(true)
      expect(targetGui.textChunks.join(" ")).toContain("GitHub Copilot")
    } finally {
      targetGui.dispose()
    }

    // 3a-ii. Reactive props.target re-navigation: devin -> user clicks Antigravity -> undefined -> devin selects Devin again!
    const renavGui = await mountGuiPage({
      rpcClient: mockRpc,
      target: "devin",
      cleanups,
    })
    try {
      expect(renavGui.selects.has("Active account")).toBe(false)
      expect(renavGui.textInputs.get("Binary path")?.getValue()).toBe("")

      renavGui.findClickableCard("Antigravity")?.()
      await renavGui.flush(25)
      expect(renavGui.selects.has("Active account")).toBe(true)
      expect(renavGui.textInputs.get("Binary path")?.getValue()).toBe("/usr/local/bin/agy")

      renavGui.setTarget(undefined)
      await renavGui.flush(20)
      expect(renavGui.selects.has("Active account")).toBe(true)

      renavGui.setTarget("devin")
      await renavGui.flush(20)
      expect(renavGui.selects.has("Active account")).toBe(false)
      expect(renavGui.textInputs.get("Binary path")?.getValue()).toBe("")
    } finally {
      renavGui.dispose()
    }

    // 3b. Env draft reset on scopeKey change (including newSecret) + Sign-Out confirmation + non-active local account rename
    const gui = await mountGuiPage({
      rpcClient: mockRpc,
      projects: [{ id: "proj_a", canonical: "/tmp/gui-proj-a", name: "Proj A" }],
      cleanups,
    })
    try {
      // Env draft open + populated + secret toggled -> switching Project scope MUST reset env draft & newSecret!
      gui.buttons.get("Add variable")?.onClick?.()
      await gui.flush(20)
      gui.textInputs.get("Variable name")?.onInput?.("STALE_DRAFT_KEY")
      gui.textInputs.get("Variable value")?.onInput?.("stale-value")
      gui.iconButtons.get("Toggle secret storage")?.onClick?.()
      await gui.flush(15)
      expect(gui.textInputs.get("Variable name")?.getValue()).toBe("STALE_DRAFT_KEY")
      expect(gui.iconButtons.get("Toggle secret storage")?.isPressed()).toBe(true)
      expect(gui.textInputs.get("Variable value")?.getType()).toBe("password")

      gui.selects.get("Project scope")?.onChange?.("/tmp/gui-proj-a")
      await gui.flush(40)
      expect(gui.textInputs.get("Variable name")).toBeUndefined()
      gui.buttons.get("Add variable")?.onClick?.()
      await gui.flush(20)
      expect(gui.textInputs.get("Variable name")?.getValue()).toBe("")
      expect(gui.textInputs.get("Variable value")?.getValue()).toBe("")
      expect(gui.iconButtons.get("Toggle secret storage")?.isPressed()).toBe(false)
      expect(gui.textInputs.get("Variable value")?.getType()).toBe("text")

      // Rename non-active Steward-local account ("bob@local.example") without switching away from active /connect account!
      const renameNonActiveBtn = gui.buttons.get("Rename bob@local.example")
      expect(renameNonActiveBtn).toBeDefined()
      renameNonActiveBtn!.onClick?.()
      await gui.flush(20)
      const labelInput = gui.textInputs.get("Account label")
      expect(labelInput).toBeDefined()
      expect(labelInput!.getValue()).toBe("bob@local.example")
      labelInput!.onInput?.("Bob Secondary Local")
      await gui.flush(10)
      gui.buttons.get("Save name")?.onClick?.()
      await gui.flush(30)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.renameAccount",
        input: { harnessId: "antigravity", accountId: "acc_local", label: "Bob Secondary Local" },
      })

      // Sign-Out confirmation parity: first click MUST NOT call providers.auth.logout!
      const signOutNonActiveBtn = gui.buttons.get("Sign out Bob Secondary Local")
      expect(signOutNonActiveBtn).toBeDefined()
      signOutNonActiveBtn!.onClick?.()
      await gui.flush(25)
      expect(rpcCalls.some((c) => c.method === "providers.auth.logout")).toBe(false)
      expect(gui.buttons.has("Confirm sign out")).toBe(true)

      // Switching harness resets pending Sign-Out confirmation.
      gui.findClickableCard("Devin")?.()
      await gui.flush(25)
      expect(gui.buttons.has("Confirm sign out")).toBe(false)

      // Back to Antigravity: click Sign out Bob Secondary Local -> Confirm sign out -> calls logout with exact accountId.
      gui.findClickableCard("Antigravity")?.()
      await gui.flush(25)
      gui.buttons.get("Sign out Bob Secondary Local")?.onClick?.()
      await gui.flush(20)
      expect(rpcCalls.some((c) => c.method === "providers.auth.logout")).toBe(false)
      gui.buttons.get("Confirm sign out")?.onClick?.()
      await gui.flush(30)
      expect(rpcCalls).toContainEqual({
        method: "providers.auth.logout",
        input: { harnessId: "antigravity", accountId: "acc_local" },
      })
    } finally {
      gui.dispose()
    }
  })

  test("4. Scoped granular deny listing: RPC, TUI, and GUI filter listDenies and clearAllDenies by selected Global vs Project scope", async () => {
    const dir = makeTempDir("acp47-denies-")
    const projA = join(dir, "proj-a")
    const projB = join(dir, "proj-b")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: projA })
    const osEnv = { platform: process.platform, arch: process.arch, env: process.env, homedir: dir }
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const denyStore = createGranularDenyKvStore(storage, { platform: osEnv.platform })
    const profiles: readonly HarnessProfile[] = [devinProfile]
    const oauth = createOAuthIntegrationController({
      profiles, storage, settingsStore, cwd: projA, accountsRoot: join(dir, "accounts"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const prov = makeBinaryProvenance(FAKE_BIN)
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "deny-host",
      cwd: projA,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary: { devin: prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      granularDenyStore: denyStore,
    })

    try {
      await denyStore.record({ harnessId: "devin", projectRoot: projA, accountId: "default", action: "bash", resource: "rm -rf /tmp/a" })
      await denyStore.record({ harnessId: "devin", projectRoot: projB, accountId: "default", action: "bash", resource: "rm -rf /tmp/b" })

      // Backward-compatible empty filter & global scope return both projects.
      const allEmpty = await invokeRpc(host, "providers.permissions.listDenies", {})
      expect(isRecord(allEmpty) && Array.isArray(allEmpty["denies"]) ? allEmpty["denies"].length : -1).toBe(2)

      const allGlobal = await invokeRpc(host, "providers.permissions.listDenies", { scope: { kind: "global" } })
      expect(isRecord(allGlobal) && Array.isArray(allGlobal["denies"]) ? allGlobal["denies"].length : -1).toBe(2)

      // Project scope returns ONLY that project's deny (even when blank projectRoot is passed).
      const onlyA = await invokeRpc(host, "providers.permissions.listDenies", {
        scope: { kind: "project", directory: projA },
        projectRoot: "   ",
      })
      const onlyADenies = isRecord(onlyA) && Array.isArray(onlyA["denies"]) ? onlyA["denies"].filter(isRecord) : []
      expect(onlyADenies).toHaveLength(1)
      expect(onlyADenies[0]?.["resource"]).toBe("rm -rf /tmp/a")

      // clearAllDenies with project scope removes ONLY projA, keeping projB intact.
      const cleared = await invokeRpc(host, "providers.permissions.clearAllDenies", {
        harnessId: "devin",
        scope: { kind: "project", directory: projA },
      })
      expect(cleared).toEqual({ removedCount: 1 })
      const remaining = await invokeRpc(host, "providers.permissions.listDenies", {})
      const remainingList = isRecord(remaining) && Array.isArray(remaining["denies"]) ? remaining["denies"].filter(isRecord) : []
      expect(remainingList).toHaveLength(1)
      expect(remainingList[0]?.["resource"]).toBe("rm -rf /tmp/b")
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }

    // TUI & GUI pass active scope to providers.permissions.listDenies
    const allDenies: ProviderPermissionDenyView[] = [
      { id: "d_a", harnessId: "devin", projectRoot: "/tmp/scope-a", accountId: "default", action: "bash", resource: "cmd-in-a", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
      { id: "d_b", harnessId: "devin", projectRoot: "/tmp/scope-b", accountId: "default", action: "bash", resource: "cmd-in-b", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
    ]
    const listDenyInputs: Array<Record<string, unknown>> = []
    const clearAllDenyInputs: Array<Record<string, unknown>> = []
    const scopedMockRpc = {
      "providers.list": async () => ({
        hostLabel: "local",
        lastCheckedAt: null,
        providers: [makeProvidersFixture()[1]!],
        capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
      }),
      "providers.permissions.listDenies": async (input: { readonly scope?: ProviderScope; readonly projectRoot?: string }) => {
        listDenyInputs.push(input)
        const trimmedRoot = input.projectRoot?.trim()
        const root = trimmedRoot !== undefined && trimmedRoot !== ""
          ? trimmedRoot
          : (input.scope?.kind === "project" ? input.scope.directory : undefined)
        return { denies: root === undefined ? allDenies : allDenies.filter((d) => d.projectRoot === root) }
      },
      "providers.permissions.clearAllDenies": async (input: Record<string, unknown>) => {
        clearAllDenyInputs.push(input)
        return { removedCount: 1 }
      },
      events: { on: () => () => {} },
    }

    // TUI scope toggle filters denies
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/scope-a", { client: { rpc: () => scopedMockRpc } })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })
    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      const globalFrame = await untilFrame(rendered, (f) => f.includes("cmd-in-a") && f.includes("cmd-in-b"))
      expect(globalFrame).toContain("cmd-in-a")
      expect(globalFrame).toContain("cmd-in-b")

      rendered.mockInput.pressKey("s")
      await tick(rendered, 45)
      const projFrame = frame(rendered)
      expect(projFrame).toContain("cmd-in-a")
      expect(projFrame).not.toContain("cmd-in-b")
      expect(listDenyInputs.some((inp) => isRecord(inp["scope"]) && inp["scope"]["kind"] === "project" && inp["scope"]["directory"] === "/tmp/scope-a")).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }

    // GUI scope change filters denies and scopes Clear all denies button & RPC
    listDenyInputs.length = 0
    clearAllDenyInputs.length = 0
    const gui = await mountGuiPage({
      rpcClient: scopedMockRpc,
      projects: [{ id: "pa", canonical: "/tmp/scope-a", name: "Scope A" }],
      cleanups,
    })
    try {
      expect(listDenyInputs.some((inp) => isRecord(inp["scope"]) && inp["scope"]["kind"] === "global")).toBe(true)
      expect(gui.findButton("Clear all denies (all projects/accounts)")).toBeDefined()
      gui.selects.get("Project scope")?.onChange?.("/tmp/scope-a")
      await gui.flush(40)
      expect(listDenyInputs.some((inp) => isRecord(inp["scope"]) && inp["scope"]["kind"] === "project" && inp["scope"]["directory"] === "/tmp/scope-a")).toBe(true)
      const clearProjBtn = gui.findButton("Clear all denies (this project)")
      expect(clearProjBtn).toBeDefined()
      expect(gui.findButton("Clear all denies (all projects/accounts)")).toBeUndefined()
      clearProjBtn!.onClick?.()
      await gui.flush(30)
      expect(clearAllDenyInputs).toContainEqual({
        scope: { kind: "project", directory: "/tmp/scope-a" },
        projectRoot: "/tmp/scope-a",
        harnessId: "devin",
      })
    } finally {
      gui.dispose()
    }
  })
})
