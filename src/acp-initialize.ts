import { parseInitializeResult } from "./acp-frames"
import { asRecord, type InitializeResult } from "./acp-types"
import { PACKAGE_NAME, PACKAGE_VERSION } from "./package-version"
import type { WireDialect } from "./wire-dialect-core"

const DIAGNOSTIC_INITIALIZE_BRAND = Symbol.for("hivemind.steward.acp.diagnosticInitializeInspection")

export type AcpSpawnMode = "runtime" | "diagnostic"

export interface DiagnosticInitializeInspection {
  readonly [DIAGNOSTIC_INITIALIZE_BRAND]: true
  readonly mode: "diagnostic"
  readonly initialized: InitializeResult | undefined
  readonly rawProtocolVersion: unknown
  readonly closed: true
}

export const buildInitializeParams = (input: {
  readonly fs: { readonly readTextFile: boolean; readonly writeTextFile: boolean }
  readonly plan: boolean
  readonly subagents: boolean
  readonly elicitation: boolean
  readonly dialect: WireDialect
}): Record<string, unknown> => {
  const dialectCaps = input.subagents ? input.dialect.clientCapabilities?.() : undefined
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: input.fs,
      terminal: false,
      session: { configOptions: { boolean: {} } },
      ...(input.plan ? { plan: {} } : {}),
      ...(input.elicitation ? { elicitation: { form: {} } } : {}),
      ...(dialectCaps?.subagents === undefined ? {} : { subagents: dialectCaps.subagents }),
      ...(dialectCaps?.meta === undefined ? {} : { _meta: dialectCaps.meta }),
    },
    clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
  }
}

const describeProtocolVersion = (value: unknown): string => {
  if (value === undefined) return "absent"
  if (value === null) return "null"
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return typeof value
}

export const validateRuntimeInitializeResult = (raw: unknown): InitializeResult => {
  const record = asRecord(raw)
  if (record === undefined) {
    throw new Error("ACP initialize returned invalid non-object result; runtime requires protocol 1")
  }
  const selected = record.protocolVersion
  if (typeof selected !== "number" || !Number.isSafeInteger(selected)) {
    throw new Error(
      `ACP initialize returned invalid protocolVersion (${describeProtocolVersion(selected)}); runtime requires integer protocol 1`,
    )
  }
  if (selected !== 1) {
    throw new Error(`ACP initialize selected protocol ${selected}; this connection offered protocol 1`)
  }
  const initialized = parseInitializeResult(raw)
  if (initialized === undefined || initialized.protocolVersion !== 1) {
    throw new Error("ACP initialize returned malformed result; runtime requires protocol 1")
  }
  return initialized
}

export const createDiagnosticInitializeInspection = (raw: unknown): DiagnosticInitializeInspection => {
  const record = asRecord(raw)
  return Object.freeze({
    [DIAGNOSTIC_INITIALIZE_BRAND]: true,
    mode: "diagnostic",
    initialized: parseInitializeResult(raw),
    rawProtocolVersion: record?.protocolVersion,
    closed: true,
  })
}

const isDiagnosticInitializeCandidate = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return false
  if (DIAGNOSTIC_INITIALIZE_BRAND in value && Reflect.get(value, DIAGNOSTIC_INITIALIZE_BRAND) === true) {
    return true
  }
  return "mode" in value && Reflect.get(value, "mode") === "diagnostic"
}

export const assertRuntimeEngineNotDiagnostic = (candidate: unknown, context: string): void => {
  if (isDiagnosticInitializeCandidate(candidate)) {
    throw new Error(`${context}: diagnostic initialize inspection cannot be admitted as a runtime engine`)
  }
  if (typeof candidate === "object" && candidate !== null && "client" in candidate) {
    if (isDiagnosticInitializeCandidate(Reflect.get(candidate, "client"))) {
      throw new Error(`${context}: diagnostic initialize inspection cannot be admitted as a runtime client`)
    }
  }
}
