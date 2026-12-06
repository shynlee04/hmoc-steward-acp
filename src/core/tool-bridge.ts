import { isCanonicalSessionUpdate } from "../protocol/canonical"
import type {
  CanonicalContentBlock,
  CanonicalPlanEntry,
  CanonicalSessionUpdate,
  CanonicalTerminalUpdate,
  CanonicalToolCallContent,
  CanonicalToolCallUpdate,
} from "../protocol/canonical"
import type { HarnessHost } from "./harness-contract"

export type ToolBridgePart =
  | { readonly kind: "tool"; readonly tool: CanonicalToolCallUpdate }
  | { readonly kind: "terminal"; readonly terminal: CanonicalTerminalUpdate }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "plan"; readonly planId: string; readonly content: string }
  | { readonly kind: "plan-removed"; readonly planId: string }
  | { readonly kind: "notice"; readonly tag: string; readonly title: string; readonly description?: string | null }

export interface ToolProjection {
  readonly parts: readonly ToolBridgePart[]
  readonly issues: readonly string[]
}

export interface ToolBridge {
  observe(update: CanonicalSessionUpdate): ToolProjection
  kindOf?(toolCallId: string): string | undefined
}

const textOf = (content: CanonicalContentBlock | undefined): string | undefined =>
  content?.type === "text" && typeof content.text === "string" ? content.text : undefined

const mergeTool = (
  current: CanonicalToolCallUpdate | undefined,
  patch: CanonicalToolCallUpdate,
): CanonicalToolCallUpdate => ({
  ...current,
  toolCallId: patch.toolCallId,
  ...(patch.name === undefined ? {} : { name: patch.name }),
  ...(patch.title === undefined ? {} : { title: patch.title }),
  ...(patch.kind === undefined ? {} : { kind: patch.kind }),
  ...(patch.status === undefined ? {} : { status: patch.status }),
  ...(patch.content === undefined ? {} : { content: patch.content }),
  ...(patch.locations === undefined ? {} : { locations: patch.locations }),
  ...(patch.rawInput === undefined ? {} : { rawInput: patch.rawInput }),
  ...(patch.rawOutput === undefined ? {} : { rawOutput: patch.rawOutput }),
})

const mergeTerminal = (
  current: CanonicalTerminalUpdate | undefined,
  patch: CanonicalTerminalUpdate,
): CanonicalTerminalUpdate => ({
  ...current,
  terminalId: patch.terminalId,
  ...(patch.command === undefined ? {} : { command: patch.command }),
  ...(patch.cwd === undefined ? {} : { cwd: patch.cwd }),
  ...(patch.output === undefined ? {} : { output: patch.output }),
  ...(patch.exitStatus === undefined ? {} : { exitStatus: patch.exitStatus }),
  ...(patch.size === undefined ? {} : { size: patch.size }),
})

const appendContent = (
  current: readonly CanonicalToolCallContent[] | null | undefined,
  content: CanonicalToolCallContent,
): readonly CanonicalToolCallContent[] => [...(current ?? []), content]

const planStatusMarker = (status: string): string =>
  status === "completed" ? "x" : status === "in_progress" ? "~" : status === "cancelled" ? "-" : " "

const formatPlanItems = (entries: readonly CanonicalPlanEntry[]): string =>
  entries
    .map((entry) => {
      const priority = entry.priority.trim()
      return `- [${planStatusMarker(entry.status)}] ${entry.content}${priority === "" ? "" : ` (${priority})`}`
    })
    .join("\n")

export const createToolBridge = (): ToolBridge => {
  const tools = new Map<string, CanonicalToolCallUpdate>()
  const terminals = new Map<string, CanonicalTerminalUpdate>()
  const terminalOutput = new Map<string, string>()
  const plans = new Map<string, string>()

  return {
    kindOf: (toolCallId) => tools.get(toolCallId)?.kind ?? undefined,
    observe: (update) => {
      if (isCanonicalSessionUpdate(update, "tool_call_update")) {
        const { sessionUpdate: _sessionUpdate, ...patch } = update
        const tool = mergeTool(tools.get(update.toolCallId), patch)
        tools.set(update.toolCallId, tool)
        return { parts: [{ kind: "tool", tool }], issues: [] }
      }
      if (isCanonicalSessionUpdate(update, "tool_call_content_chunk")) {
        const prior = tools.get(update.toolCallId) ?? { toolCallId: update.toolCallId }
        const tool = { ...prior, content: appendContent(prior.content, update.content) }
        tools.set(update.toolCallId, tool)
        return { parts: [{ kind: "tool", tool }], issues: [] }
      }
      if (isCanonicalSessionUpdate(update, "terminal_update")) {
        const { sessionUpdate: _sessionUpdate, ...patch } = update
        const prior = terminals.get(update.terminalId)
        const terminal = mergeTerminal(prior, patch)
        terminals.set(update.terminalId, terminal)
        return { parts: [{ kind: "terminal", terminal }], issues: [] }
      }
      if (isCanonicalSessionUpdate(update, "terminal_output_chunk")) {
        const prior = terminals.get(update.terminalId) ?? { terminalId: update.terminalId }
        const output = `${terminalOutput.get(update.terminalId) ?? ""}${update.data}`
        terminalOutput.set(update.terminalId, output)
        const terminal = { ...prior, output: { data: output } }
        terminals.set(update.terminalId, terminal)
        return { parts: [{ kind: "terminal", terminal }], issues: [] }
      }
      if (
        isCanonicalSessionUpdate(update, "agent_message_chunk") ||
        isCanonicalSessionUpdate(update, "agent_thought_chunk") ||
        isCanonicalSessionUpdate(update, "compaction_summary_chunk") ||
        isCanonicalSessionUpdate(update, "session_message_chunk")
      ) {
        const text = textOf(update.content)
        return text === undefined
          ? { parts: [], issues: [`unsupported-content:${update.content.type}`] }
          : { parts: [{ kind: "text", text }], issues: [] }
      }
      if (isCanonicalSessionUpdate(update, "plan_update")) {
        if (
          update.plan.type === "markdown" &&
          typeof update.plan.planId === "string" &&
          typeof update.plan.content === "string"
        ) {
          plans.set(update.plan.planId, update.plan.content)
          return { parts: [{ kind: "plan", planId: update.plan.planId, content: update.plan.content }], issues: [] }
        }
        if (
          update.plan.type === "items" &&
          typeof update.plan.planId === "string" &&
          Array.isArray(update.plan.entries)
        ) {
          const content = formatPlanItems(update.plan.entries)
          plans.set(update.plan.planId, content)
          return {
            parts: [{ kind: "plan", planId: update.plan.planId, content }],
            issues: [],
          }
        }
      }
      if (isCanonicalSessionUpdate(update, "plan_removed")) {
        if (!plans.delete(update.planId)) return { parts: [], issues: [] }
        return { parts: [{ kind: "plan-removed", planId: update.planId }], issues: [] }
      }
      if (isCanonicalSessionUpdate(update, "notice")) {
        return { parts: [{ kind: "notice", tag: update.sessionUpdate, title: update.title, description: update.description }], issues: [] }
      }
      if (isCanonicalSessionUpdate(update, "state_update") || isCanonicalSessionUpdate(update, "config_option_update")) return { parts: [], issues: [] }
      return { parts: [], issues: [`unsupported-update:${update.sessionUpdate}`] }
    },
  }
}

export type EffectGuardVerdict =
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly reason: string; readonly attribution?: "workspace" | "host-policy" | "os-permission" }

export interface CanonicalEffectGuard {
  authorize(input: {
    readonly sessionId: string
    readonly action: string
    readonly resources: readonly string[]
  }): Promise<EffectGuardVerdict>
}

export class HostCallbackRefused extends Error {
  readonly attribution: "workspace" | "host-policy" | "os-permission" | undefined

  constructor(verdict: Extract<EffectGuardVerdict, { readonly kind: "deny" }>) {
    super(verdict.reason)
    this.name = "HostCallbackRefused"
    this.attribution = verdict.attribution
  }
}

export const guardHarnessHost = (host: HarnessHost, guard: CanonicalEffectGuard): HarnessHost => {
  const authorize = async (sessionId: string, action: string, resources: readonly string[]): Promise<void> => {
    const verdict = await guard.authorize({ sessionId, action, resources })
    if (verdict.kind === "deny") throw new HostCallbackRefused(verdict)
  }
  return {
    ...(host.requestPermission === undefined ? {} : { requestPermission: host.requestPermission }),
    ...(host.readTextFile === undefined ? {} : {
      readTextFile: async (request) => {
        await authorize(request.sessionId, "read", [request.path])
        return host.readTextFile!(request)
      },
    }),
    ...(host.writeTextFile === undefined ? {} : {
      writeTextFile: async (request) => {
        await authorize(request.sessionId, "edit", [request.path])
        await host.writeTextFile!(request)
      },
    }),
    ...(host.createTerminal === undefined ? {} : {
      createTerminal: async (request) => {
        await authorize(request.sessionId, "shell", [request.command, ...(request.args ?? [])])
        return host.createTerminal!(request)
      },
    }),
    ...(host.terminalOutput === undefined ? {} : {
      terminalOutput: async (request) => {
        await authorize(request.sessionId, "terminal/output", [request.terminalId])
        return host.terminalOutput!(request)
      },
    }),
    ...(host.waitForTerminalExit === undefined ? {} : {
      waitForTerminalExit: async (request) => {
        await authorize(request.sessionId, "terminal/wait", [request.terminalId])
        return host.waitForTerminalExit!(request)
      },
    }),
    ...(host.killTerminal === undefined ? {} : {
      killTerminal: async (request) => {
        await authorize(request.sessionId, "terminal/kill", [request.terminalId])
        await host.killTerminal!(request)
      },
    }),
    ...(host.releaseTerminal === undefined ? {} : {
      releaseTerminal: async (request) => {
        await authorize(request.sessionId, "terminal/release", [request.terminalId])
        await host.releaseTerminal!(request)
      },
    }),
  }
}
