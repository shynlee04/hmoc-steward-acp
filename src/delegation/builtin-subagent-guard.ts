import { historicalOwnerOf, QUARANTINED_HARNESS_METADATA, RUNTIME_PROFILES } from "../harness-profile"
import type { HistoricalProviderOwner } from "../harness-profile"
import { asPlainRecord } from "../protocol/plain-record"

const suppliedModel = (input: Record<string, unknown>): string | undefined =>
  typeof input.model === "string" && input.model !== "" ? input.model : undefined

const refuseLegacySelection = (model: string, profiles: readonly HistoricalProviderOwner[]): void => {
  const slash = model.indexOf("/")
  const provider = slash === -1 ? model : model.slice(0, slash)
  const owner = historicalOwnerOf(provider, [...profiles, ...QUARANTINED_HARNESS_METADATA])
  const quarantined = QUARANTINED_HARNESS_METADATA.find((profile) => profile.provider === provider)
  if (owner === undefined && quarantined === undefined) return
  const canonical = owner?.provider ?? quarantined?.provider
  const correction = RUNTIME_PROFILES.some((profile) => profile.id === (owner?.id ?? quarantined?.id))
    ? `Select "${canonical}/<model>[#variant]" instead.`
    : "This Harness is not registered in this build."
  throw new Error(
    `subagent: legacy-namespace-refused — "${model}" names the retired "${provider}" Provider. ${correction}`,
  )
}

export type SubagentSelectionGuard = (event: {
  readonly tool: string
  readonly sessionID?: string
  readonly id?: string
  readonly input: unknown
}) => void | Promise<void>

export type SelectionObserver = (event: {
  readonly tool: string
  readonly sessionID: string
  readonly id: string
  readonly input: {
    readonly agent: string
    readonly model?: string
    readonly sessionID?: string
  }
}) => void | Promise<void>

export interface AuthorizeAndObserveSubagentCallParams {
  readonly guard: SubagentSelectionGuard
  readonly observers: readonly SelectionObserver[]
  readonly sessionID: string
  readonly callID: string
  readonly args: {
    readonly agent: string
    readonly model?: string
    readonly sessionID?: string
  }
}

export const nativeBuiltinSelectionGuard = (
  profiles: readonly HistoricalProviderOwner[] = RUNTIME_PROFILES,
): ((event: { readonly tool: string; readonly input: unknown }) => void) => (event) => {
  if (event.tool !== "subagent") return
  const record = asPlainRecord(event.input)
  if (record === undefined) return
  const model = suppliedModel(record)
  if (model !== undefined) refuseLegacySelection(model, profiles)
}

export const authorizeAndObserveSubagentToolCall = async (
  params: AuthorizeAndObserveSubagentCallParams,
): Promise<void> => {
  const input = {
    agent: params.args.agent,
    ...(params.args.model === undefined ? {} : { model: params.args.model }),
    ...(params.args.sessionID === undefined ? {} : { sessionID: params.args.sessionID }),
  }
  const event = {
    tool: "subagent" as const,
    sessionID: params.sessionID,
    id: params.callID,
    input,
  }
  await params.guard(event)
  for (const observer of params.observers) {
    await observer(event)
  }
}
