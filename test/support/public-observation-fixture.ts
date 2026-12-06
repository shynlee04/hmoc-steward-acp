import type { SessionUpdate } from "../../src/acp"
import { DEVIN_WIRE } from "./dialect-fixtures"

/**
 * Public synthetic observation fixtures for ND-23 wire normalization tests.
 * Provides deterministic, owned JSON-RPC session updates without coupling
 * to private session captures or external files.
 */

export const SCRIPTED_SKILL_ID = "public-skill-1"
export const SCRIPTED_SKILL_NAME = "playbook-authoring-a-skill"

/**
 * Scripted skill activation frames (ND-23 skill ID normalization).
 * Minimal typed wire-shaped tool_call and tool_call_update frames.
 */
export const SCRIPTED_SKILL_FRAMES = [
  {
    sessionUpdate: "tool_call",
    toolCallId: SCRIPTED_SKILL_ID,
    status: "pending",
    rawInput: { skill: SCRIPTED_SKILL_NAME },
    title: `Invoked skill ${SCRIPTED_SKILL_NAME}`,
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "skill" },
  },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: SCRIPTED_SKILL_ID,
    status: "completed",
  },
] as const satisfies readonly SessionUpdate[]

export const SCRIPTED_WEBFETCH_ID = "public-webfetch-1"
export const SCRIPTED_WEBFETCH_URL = "https://opencode.ai/v2/docs/cli/acp/"

/**
 * Scripted webfetch frames (ND-23 webfetch generic card fallback).
 * Minimal typed wire-shaped tool_call and tool_call_update frames.
 */
export const SCRIPTED_WEBFETCH_FRAMES = [
  {
    sessionUpdate: "tool_call",
    toolCallId: SCRIPTED_WEBFETCH_ID,
    status: "pending",
    kind: "fetch",
    rawInput: { url: SCRIPTED_WEBFETCH_URL },
    title: `Fetched ${SCRIPTED_WEBFETCH_URL}`,
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "webfetch" },
  },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: SCRIPTED_WEBFETCH_ID,
    status: "completed",
    rawOutput: { text: "Simulated fetch output" },
  },
] as const satisfies readonly SessionUpdate[]
