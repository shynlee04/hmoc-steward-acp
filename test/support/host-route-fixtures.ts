import type { SessionRequestKind } from "@opencode/plugin/promise/session"
import { antigravityProfile } from "../../src/harness-antigravity"

// REQ-HARN-33: the route fixture names the canonical Antigravity Provider the
// plugin now registers. The historical `antigravity-native` alias is a
// read-compatibility record, never the fixture's primary namespace.
export const HOST_ROUTE_PROVIDER = antigravityProfile.provider

export interface HostModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export const hostModelRef = (id: string, variant?: string): HostModelRef => ({
  providerID: HOST_ROUTE_PROVIDER,
  id,
  ...(variant === undefined ? {} : { variant }),
})

export const hostModelText = (model: HostModelRef): string =>
  model.variant === undefined || model.variant === "default"
    ? `${model.providerID}/${model.id}`
    : `${model.providerID}/${model.id}#${model.variant}`

export const hostModelResolveEvent = (
  sessionID: string,
  agent: string,
  kind: SessionRequestKind,
  model: HostModelRef,
) => ({ sessionID, agent, kind, model: { ...model } })

export const hostModelRequestEvent = (
  sessionID: string,
  agent: string,
  kind: SessionRequestKind,
  model: HostModelRef,
) => {
  const headers: Record<string, string> = {}
  return { sessionID, agent, kind, model: { ...model }, headers }
}

export const hostSubagentInput = (input: {
  readonly agent: string
  readonly description: string
  readonly prompt: string
  readonly model?: string
  readonly sessionID?: string
}) => ({
  agent: input.agent,
  description: input.description,
  prompt: input.prompt,
  ...(input.model === undefined ? {} : { model: input.model }),
  ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
})

export const hostSubagentProgressEvent = (
  parentSessionID: string,
  callID: string,
  childSessionID: string,
) => ({
  type: "session.tool.progress",
  data: {
    sessionID: parentSessionID,
    assistantMessageID: "msg_mh73parent00000000001",
    id: callID,
    metadata: { sessionID: childSessionID, status: "running" },
  },
})

export const AGY_1_4_3_CATALOG = [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto_edit", name: "Auto Edit" },
      { value: "yolo", name: "YOLO" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-3.8-flash",
    options: [
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    ],
  },
  {
    id: "thinking_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
]

export const AGY_1_4_3_MODEL_THINKING = JSON.stringify({
  "gemini-4-hydrogen": {
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  "gemini-3.8-flash": {
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
})

export const hostRouteCases = [
  {
    path: "root",
    sessionID: "ses_mh73root00000000000001",
    agent: "mh73-role",
    kind: "primary",
    requested: hostModelRef("gemini-4-hydrogen", "xhigh"),
    resolved: hostModelRef("gemini-4-hydrogen", "xhigh"),
    parentID: undefined,
    subagent: undefined,
    driveOrigin: "root-session-selection",
    productionOrigin: "unknown",
  },
  {
    path: "builtin-explicit",
    sessionID: "ses_mh73explicit0000000001",
    agent: "mh73-role",
    kind: "primary",
    requested: hostModelRef("gemini-4-hydrogen", "xhigh"),
    resolved: hostModelRef("gemini-4-hydrogen", "xhigh"),
    parentID: "ses_mh73parent00000000001",
    subagent: hostSubagentInput({
      agent: "mh73-role",
      description: "explicit route",
      prompt: "explicit marker",
      model: `${HOST_ROUTE_PROVIDER}/gemini-4-hydrogen#xhigh`,
    }),
    driveOrigin: "builtin-explicit",
    productionOrigin: "explicit-model",
  },
  {
    path: "builtin-named-agent",
    sessionID: "ses_mh73named0000000000001",
    agent: "mh73-role",
    kind: "primary",
    requested: hostModelRef("gemini-4-hydrogen", "xhigh"),
    resolved: hostModelRef("gemini-4-hydrogen", "xhigh"),
    parentID: "ses_mh73parent00000000001",
    subagent: hostSubagentInput({
      agent: "mh73-role",
      description: "named route",
      prompt: "named marker",
    }),
    driveOrigin: "builtin-named-agent",
    productionOrigin: "named-agent-model",
  },
  {
    path: "command-model",
    sessionID: "ses_mh73commandmodel000001",
    agent: "mh73-role",
    kind: "primary",
    requested: hostModelRef("gemini-4-hydrogen", "xhigh"),
    resolved: hostModelRef("gemini-4-hydrogen", "xhigh"),
    parentID: "ses_mh73parent00000000001",
    subagent: undefined,
    driveOrigin: "command-model",
    productionOrigin: "unknown",
  },
  {
    path: "command-inherited",
    sessionID: "ses_mh73commandinherit0001",
    agent: "mh73-role",
    kind: "primary",
    requested: hostModelRef("gemini-4-hydrogen", "xhigh"),
    resolved: hostModelRef("gemini-4-hydrogen", "xhigh"),
    parentID: "ses_mh73parent00000000001",
    subagent: undefined,
    driveOrigin: "command-inherited",
    productionOrigin: "unknown",
  },
] as const
