import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))

export interface GuiNode {
  readonly type: string
  readonly props: Record<string, unknown>
  readonly children: readonly GuiNode[]
  readonly content: string
}

export interface MockEditor {
  Text(): string
  SetText(text: string): void
  Version(): number
}

export interface GuiCall {
  readonly rpcId: string
  readonly method: string
  readonly input: unknown
}

export type GuiRpcHandler = (input: unknown) => unknown

export interface GuiHarnessOptions {
  readonly rpc?: Readonly<Record<string, unknown>>
  readonly routed?: { readonly directory: string }
  readonly sessions?: ReadonlyArray<{ readonly directory: string }>
  readonly layout?: { readonly OpenSettings: (pageId: string) => void }
  readonly withServer?: boolean
}

export interface GuiHarness {
  readonly page: Readonly<Record<string, unknown>>
  readonly command: Readonly<Record<string, unknown>>
  readonly rpcCalls: readonly GuiCall[]
  readonly openedSettings: readonly string[]
  readonly toasts: readonly string[]
  render(target?: string): GuiNode
  flush(): Promise<void>
  press(root: GuiNode, text: string): Promise<void>
  changeSelect(root: GuiNode, label: string, value: string): Promise<void>
  toggleSwitch(root: GuiNode, label: string, checked: boolean): Promise<void>
  setField(root: GuiNode, label: string, text: string): void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const makeNode = (type: string, props: Record<string, unknown>, children: readonly unknown[], content = ""): GuiNode => ({
  type,
  props,
  children: children.filter(isRecordNode),
  content,
})

const isRecordNode = (value: unknown): value is GuiNode =>
  isRecord(value) && typeof value["type"] === "string" && isRecord(value["props"]) && Array.isArray(value["children"]) && typeof value["content"] === "string"

const formatText = (content: string | number, args: readonly unknown[]): string =>
  String(content).replace(/\{(\d+)\}/g, (match, index: string) => {
    const value = args[Number(index) - 1]
    return value === undefined ? match : String(value)
  })

const createMockUi = (): Record<string, (...args: unknown[]) => unknown> => ({
  row: (props, children) => makeNode("row", isRecord(props) ? props : {}, Array.isArray(children) ? children : []),
  col: (props, children) => makeNode("col", isRecord(props) ? props : {}, Array.isArray(children) ? children : []),
  box: (props, children) => makeNode("box", isRecord(props) ? props : {}, Array.isArray(children) ? children : []),
  text: (content, props, ...args) =>
    makeNode("text", isRecord(props) ? props : {}, [], formatText(typeof content === "string" || typeof content === "number" ? content : "", args)),
  button: (props) => makeNode("button", isRecord(props) ? props : {}, [], isRecord(props) && typeof props["text"] === "string" ? props["text"] : ""),
  badge: (props) => makeNode("badge", isRecord(props) ? props : {}, [], isRecord(props) && typeof props["text"] === "string" ? props["text"] : ""),
  select: (props) => makeNode("select", isRecord(props) ? props : {}, [], isRecord(props) && typeof props["label"] === "string" ? props["label"] : ""),
  field: (props) =>
    makeNode("field", isRecord(props) ? props : {}, [], isRecord(props) && typeof props["label"] === "string" ? props["label"] : ""),
  switch: (props) => makeNode("switch", isRecord(props) ? props : {}, [], isRecord(props) && typeof props["label"] === "string" ? props["label"] : ""),
  divider: (props) => makeNode("divider", isRecord(props) ? props : {}, []),
  settingsRow: (props, control) => makeNode("settingsRow", isRecord(props) ? props : {}, control === undefined ? [] : [control]),
  settingsList: (props, rows) => makeNode("settingsList", isRecord(props) ? props : {}, Array.isArray(rows) ? rows : []),
})

const createEditor = (initial = ""): MockEditor => {
  let text = initial
  let version = 0
  return {
    Text: () => text,
    SetText: (next: string) => {
      text = next
      version += 1
    },
    Version: () => version,
  }
}

const loadWindowSetup = (): ((ctx: unknown) => void) => {
  const source = readFileSync(join(ROOT, "gui", "init.ts"), "utf8")
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
  const mod: { exports: unknown } = { exports: {} }
  const mockUi = createMockUi()
  const mockRequire = (id: string): unknown => {
    if (id === "@opencode/plugin") return { defineWindow: (setup: unknown) => ({ setup }) }
    if (id === "@opencode/ui") return mockUi
    throw new Error(`unexpected Psychoscript GUI require: ${id}`)
  }
  const tempDir = mkdtempSync(join(tmpdir(), "psychoscript-gui-"))
  const wrapperPath = join(tempDir, "load-gui.cjs")
  try {
    writeFileSync(wrapperPath, `module.exports = function(require, module, exports) {\n${js}\n};\n`, "utf8")
    const loader = createRequire(wrapperPath)
    const resolved = loader.resolve(wrapperPath)
    const run: unknown = loader(wrapperPath)
    delete loader.cache[resolved]
    if (typeof run !== "function") throw new Error("Psychoscript GUI loader is not callable")
    Reflect.apply(run, undefined, [mockRequire, mod, mod.exports])
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  const exported = mod.exports
  if (!isRecord(exported) || typeof exported["setup"] !== "function") {
    throw new Error("gui/init.ts did not export plugin.defineWindow(setup)")
  }
  const setup: unknown = exported["setup"]
  if (typeof setup !== "function") throw new Error("gui/init.ts setup is not callable")
  return (ctx: unknown) => {
    Reflect.apply(setup, undefined, [ctx])
  }
}

export const mountPsychoscriptGui = (options: GuiHarnessOptions = {}): GuiHarness => {
  const setup = loadWindowSetup()
  const pages: Array<Readonly<Record<string, unknown>>> = []
  const commands: Array<Readonly<Record<string, unknown>>> = []
  const rpcCalls: GuiCall[] = []
  const openedSettings: string[] = []
  const toasts: string[] = []
  const rpc = options.rpc ?? {}
  let signalVersion = 0

  const server = {
    RpcAsync: async (rpcId: string, method: string, input?: unknown) => {
      rpcCalls.push({ rpcId, method, input })
      const handler = rpc[method]
      if (typeof handler !== "function") return { ok: false, status: 404, text: "", error: `missing mock RPC method ${method}` }
      try {
        const json = await Reflect.apply(handler, undefined, [input])
        return { ok: true, status: 200, json, text: "" }
      } catch (cause) {
        return { ok: false, status: 400, text: "", error: cause instanceof Error ? cause.message : String(cause) }
      }
    },
  }
  const services: Record<string, unknown> = {
    ...(options.withServer === false ? {} : { Server: server }),
    Toast: { Error: (_title: string, description?: string) => { toasts.push(description ?? "") } },
    Layout: { OpenSettings: (pageId: string) => { openedSettings.push(pageId); options.layout?.OpenSettings(pageId) } },
    ...(options.sessions === undefined && options.routed === undefined
      ? {}
      : {
          Sessions: {
            Routed: () => options.routed ?? null,
            List: () => options.sessions ?? [],
          },
        }),
  }
  const ctx: Record<string, unknown> = {
    id: "hmoc-steward-acp",
    half: "window",
    contract: "1.22",
    options: {},
    services,
    GetService: (name: string) => services[name],
    AddSettingsPage: (spec: unknown) => {
      if (isRecord(spec)) pages.push(spec)
      return { Withdraw: () => {}, Refresh: () => {} }
    },
    AddCommand: (spec: unknown) => {
      if (isRecord(spec)) commands.push(spec)
      return { Withdraw: () => {}, Refresh: () => {} }
    },
    CreateSignal: () => ({
      Connect: () => ({ Connected: false, Disconnect: () => {} }),
      Once: () => ({ Connected: false, Disconnect: () => {} }),
      Wait: async () => undefined,
      Fire: () => { signalVersion += 1 },
      Version: () => signalVersion,
    }),
    CreateEditor: (initial?: string) => createEditor(initial),
  }
  setup(ctx)
  const page = pages[0]
  const command = commands[0]
  if (page === undefined) throw new Error("gui/init.ts did not register a settings page")
  const renderFn = page["render"]
  if (typeof renderFn !== "function") throw new Error("settings page render is not callable")
  const view = {
    dark: false,
    reducedMotion: false,
    Memo: (_key: string, _version: unknown, build: () => GuiNode) => build(),
    Handler: (callback: unknown) => callback,
  }
  const render = (target?: string): GuiNode => {
    const result: unknown = Reflect.apply(renderFn, page, [view, target === undefined ? {} : { target }])
    if (!isRecordNode(result)) throw new Error("settings page render did not return a UI node")
    return result
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  return {
    page,
    command: command ?? {},
    rpcCalls,
    openedSettings,
    toasts,
    render,
    flush,
    press: async (root, text) => {
      const button = findNode(root, (node) => node.type === "button" && node.props["text"] === text)
      if (button === undefined) throw new Error(`button not found: ${text}`)
      const onPress = button.props["onPress"]
      if (typeof onPress !== "function") return
      await Promise.resolve(Reflect.apply(onPress, undefined, [{ kind: "press" }]))
    },
    changeSelect: async (root, label, value) => {
      const select = findNode(root, (node) => node.type === "select" && node.props["label"] === label)
      if (select === undefined) throw new Error(`select not found: ${label}`)
      const onChange = select.props["onChange"]
      if (typeof onChange !== "function") return
      await Promise.resolve(Reflect.apply(onChange, undefined, [{ kind: "change", value }]))
    },
    toggleSwitch: async (root, label, checked) => {
      const control = findNode(root, (node) => node.type === "switch" && node.props["label"] === label)
      if (control === undefined) throw new Error(`switch not found: ${label}`)
      const onChange = control.props["onChange"]
      if (typeof onChange !== "function") return
      await Promise.resolve(Reflect.apply(onChange, undefined, [{ kind: "change", checked }]))
    },
    setField: (root, label, text) => {
      const field = findNode(root, (node) => node.type === "field" && node.props["label"] === label)
      if (field === undefined) throw new Error(`field not found: ${label}`)
      const editor = field.props["editor"]
      if (!isRecord(editor) || typeof editor["SetText"] !== "function") throw new Error(`field ${label} has no editor`)
      Reflect.apply(editor["SetText"], editor, [text])
    },
  }
}

export const findNode = (root: GuiNode, predicate: (node: GuiNode) => boolean): GuiNode | undefined => {
  if (predicate(root)) return root
  for (const child of root.children) {
    const found = findNode(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

export const nodeText = (root: GuiNode): string =>
  [root.content, ...root.children.map(nodeText)].filter((part) => part !== "").join(" ")
