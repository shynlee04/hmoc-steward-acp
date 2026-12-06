import type { CanonicalHostCallbacks } from "../protocol/canonical"
import type { CanonicalPermissionHandler } from "../protocol/permission"

export type HarnessWireProtocol = 1 | 2

export interface HarnessAdapter {
  readonly id: string
  readonly displayName: string
  readonly wireProtocol: HarnessWireProtocol
}

export type HarnessHost = CanonicalHostCallbacks & {
  readonly requestPermission?: CanonicalPermissionHandler
}

export class HarnessContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HarnessContractError"
  }
}

const HARNESS_ID = /^[a-z0-9][a-z0-9-]*$/

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const defineHarnessAdapter = (input: unknown): HarnessAdapter => {
  if (!isRecord(input)) throw new HarnessContractError("Harness adapter must be an object")
  const id = input["id"]
  if (typeof id !== "string" || !HARNESS_ID.test(id)) {
    throw new HarnessContractError("Harness adapter id must be a lowercase alphanumeric or dash identifier")
  }
  const displayName = input["displayName"]
  if (typeof displayName !== "string" || displayName.trim().length === 0) {
    throw new HarnessContractError("Harness adapter displayName must be a non-empty string")
  }
  const wireProtocol = input["wireProtocol"]
  if (wireProtocol !== 1 && wireProtocol !== 2) {
    throw new HarnessContractError("Harness adapter wireProtocol must be 1 or 2")
  }
  return Object.freeze({ id, displayName: displayName.trim(), wireProtocol })
}
