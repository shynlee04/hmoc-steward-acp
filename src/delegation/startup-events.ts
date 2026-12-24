import { isTrackedLifecycleOrInboxEvent } from "./steward-execution-tracker"

const isEventRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export type DeferredCredentialReplayEvent = {
  readonly type: "credential.updated" | "credential.switched"
  readonly data?: { readonly integrationID: string }
}

export interface StartupEventPumpDeps<Event> {
  readonly subscribe: (input: { readonly signal: AbortSignal }) => AsyncIterable<Event>
  readonly stewardProviders: ReadonlySet<string>
  readonly replayCredentialEvent: (event: DeferredCredentialReplayEvent) => Promise<void>
  readonly onDeferredError?: (integrationID: string, error: unknown) => void
  readonly onPumpError?: (error: unknown) => void
  readonly deferredLimit?: number
  readonly lifecycleLimit?: number
}

export interface StartupEventPump<Event> {
  readonly mountAndDrain: (handler: (event: Event) => Promise<void>) => Promise<void>
  readonly stop: () => Promise<void>
}

// Two-phase event pump (ADR-15D / CS-DBG-01): credential events and non-replay
// session lifecycle/inbox events arriving while providers mount are buffered
// (bounded) and drained (credentials then lifecycle/inbox FIFO) BEFORE live
// mounted delivery begins, so live events never overtake buffered startup updates.
export const createStartupEventPump = <Event>(deps: StartupEventPumpDeps<Event>): StartupEventPump<Event> => {
  const deferredLimit = Math.max(1, deps.deferredLimit ?? 16)
  const lifecycleLimit = Math.max(1, deps.lifecycleLimit ?? 256)
  const eventSignal = new AbortController()
  const deferredCredentials = new Map<string, { readonly preferOpenCodeActive: boolean }>()
  const deferredLifecycle: Event[] = []
  let setupMounted = false
  let handleMountedEvent: (event: Event) => Promise<void> = async () => undefined

  const captureDeferredEvent = (event: Event): void => {
    if (!isEventRecord(event)) return
    const type = event["type"]
    if (type === "credential.updated" || type === "credential.switched" || type === "credential.removed") {
      const data = isEventRecord(event["data"]) ? event["data"] : undefined
      const rawIntegrationID = data !== undefined && typeof data["integrationID"] === "string"
        ? data["integrationID"].trim()
        : ""
      const integrationID = rawIntegrationID === "" ? "*" : rawIntegrationID
      if (integrationID !== "*" && !deps.stewardProviders.has(integrationID)) return
      const incomingPrefer = type === "credential.switched"
      if (!deferredCredentials.has(integrationID) && deferredCredentials.size >= deferredLimit) {
        let preferOpenCodeActive = incomingPrefer
        for (const entry of deferredCredentials.values()) {
          if (entry.preferOpenCodeActive) {
            preferOpenCodeActive = true
            break
          }
        }
        deferredCredentials.clear()
        deferredCredentials.set("*", { preferOpenCodeActive })
        return
      }
      const prior = deferredCredentials.get(integrationID)
      deferredCredentials.set(integrationID, {
        preferOpenCodeActive: incomingPrefer || prior?.preferOpenCodeActive === true,
      })
      return
    }
    if (isTrackedLifecycleOrInboxEvent(event)) {
      if (deferredLifecycle.length >= lifecycleLimit) deferredLifecycle.shift()
      deferredLifecycle.push(event)
    }
  }

  const eventPump = (async () => {
    try {
      for await (const event of deps.subscribe({ signal: eventSignal.signal })) {
        if (!setupMounted) {
          captureDeferredEvent(event)
          continue
        }
        await handleMountedEvent(event)
      }
    } catch (error) {
      if (!eventSignal.signal.aborted) {
        deps.onPumpError?.(error)
      }
    }
  })()

  const mountAndDrain = async (handler: (event: Event) => Promise<void>): Promise<void> => {
    handleMountedEvent = handler
    while (
      (deferredCredentials.size > 0 || deferredLifecycle.length > 0) &&
      !eventSignal.signal.aborted
    ) {
      while (deferredCredentials.size > 0 && !eventSignal.signal.aborted) {
        const pending = [...deferredCredentials.entries()]
        deferredCredentials.clear()
        for (const [integrationID, intent] of pending) {
          if (eventSignal.signal.aborted) return
          const replayEvent: DeferredCredentialReplayEvent = {
            type: intent.preferOpenCodeActive ? "credential.switched" : "credential.updated",
            ...(integrationID === "*" ? {} : { data: { integrationID } }),
          }
          await deps.replayCredentialEvent(replayEvent).catch((error: unknown) => {
            deps.onDeferredError?.(integrationID, error)
          })
        }
      }
      if (eventSignal.signal.aborted) return
      const buffered = deferredLifecycle.shift()
      if (buffered !== undefined) {
        await handleMountedEvent(buffered).catch((error: unknown) => {
          deps.onPumpError?.(error)
        })
      }
    }
    if (!eventSignal.signal.aborted) {
      setupMounted = true
    }
  }

  const stop = async (): Promise<void> => {
    eventSignal.abort()
    await eventPump.catch(() => undefined)
  }

  return { mountAndDrain, stop }
}
