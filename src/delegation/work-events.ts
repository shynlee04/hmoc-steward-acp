import { OpenCode, type OpenCodeEvent } from "@opencode/client"
import type { DiscoveredEndpoint } from "../opencode/native-host"
import { consentPostErrorCode } from "../opencode/host-permission"
import { isPlainRecord } from "../protocol/plain-record"

export interface NativeWorkEventSubscription {
  close(): Promise<void>
}

type PublicEventEnvelope = { readonly type: string; readonly data: Record<string, unknown>; readonly id?: string }

const isValidPublicEvent = (value: unknown): value is PublicEventEnvelope => {
  if (!isPlainRecord(value)) return false
  if (typeof value.type !== "string" || value.type.length === 0) return false
  if (value.id !== undefined && (typeof value.id !== "string" || value.id.length === 0)) return false
  if (!isPlainRecord(value.data)) return false
  return true
}

const isValidServerConnected = (value: unknown): value is PublicEventEnvelope =>
  isValidPublicEvent(value) && value.type === "server.connected"

const scrubText = (input: string, secrets: readonly string[]): string => {
  let output = input
  for (const secret of secrets) {
    if (secret.length > 0 && output.includes(secret)) {
      output = output.split(secret).join("<redacted>")
    }
  }
  return output
}

const sanitizeError = (error: unknown, secrets: readonly string[]): Error => {
  if (error instanceof Error) {
    const message = scrubText(error.message || "work event stream failed", secrets)
    const sanitized = new Error(message)
    sanitized.name = error.name
    const code = consentPostErrorCode(error)
    if (code !== undefined) Object.assign(sanitized, { code })
    return sanitized
  }
  const text = typeof error === "string" ? scrubText(error, secrets) : "work event stream failed"
  return new Error(text)
}

const wrapResponseBody = (
  upstream: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  registerCancel: (promise: Promise<void>) => void,
  onSourceEnd: () => void,
): { readonly stream: ReadableStream<Uint8Array>; readonly cancelOnce: () => Promise<void> } => {
  const reader = upstream.getReader()
  let cancelPromise: Promise<void> | undefined

  const removeAbortListener = () => {
    signal?.removeEventListener("abort", onAbort)
  }

  const cancelOnce = (): Promise<void> => {
    if (cancelPromise === undefined) {
      removeAbortListener()
      cancelPromise = (async () => {
        try {
          await reader.cancel()
        } catch {
          // ignore stream cancel errors on teardown
        } finally {
          try { reader.releaseLock() } catch {}
        }
      })()
      registerCancel(cancelPromise)
    }
    return cancelPromise
  }

  function onAbort() {
    void cancelOnce()
  }

  if (signal?.aborted) {
    void cancelOnce()
  } else {
    signal?.addEventListener("abort", onAbort, { once: true })
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (signal?.aborted || cancelPromise !== undefined) {
          await cancelOnce()
          try {
            controller.close()
          } catch {
            // controller already closed
          }
          return
        }
        try {
          const next = await reader.read()
          if (next.done || signal?.aborted || cancelPromise !== undefined) {
            if (signal?.aborted || cancelPromise !== undefined) {
              await cancelOnce()
            } else {
              removeAbortListener()
              try { reader.releaseLock() } catch {}
              onSourceEnd()
            }
            try {
              controller.close()
            } catch {
              // controller already closed
            }
            return
          }
          controller.enqueue(next.value)
        } catch (err) {
          if (signal?.aborted || cancelPromise !== undefined) {
            await cancelOnce()
            try {
              controller.close()
            } catch {
              // controller already closed
            }
            return
          }
          removeAbortListener()
          try { reader.releaseLock() } catch {}
          onSourceEnd()
          controller.error(err)
        }
      },
      async cancel() {
        await cancelOnce()
      },
    },
    { highWaterMark: 1 },
  )

  return { stream, cancelOnce }
}

export function openNativeWorkEvents(
  endpoint: DiscoveredEndpoint,
  options: {
    readonly signal: AbortSignal
    readonly onEvent: (event: OpenCodeEvent) => void
    readonly onDisconnect: (error: unknown) => void
    // Fires once the transport has delivered a validated SSE stream carrying a
    // usable server.connected handshake, i.e. the server has registered this
    // feed and may already have emitted events. Distinct from readiness: the
    // handshake can still be unusable in that the source ends immediately
    // after, and from then on the feed may have lost events no reconnect can
    // replay. A 200 whose content type is not SSE, or whose first frame is not
    // server.connected, never establishes.
    readonly onEstablished?: () => void
    readonly fetch?: typeof globalThis.fetch
  },
): Promise<NativeWorkEventSubscription> {
  if (options.signal.aborted) {
    return Promise.reject(new Error("work event subscription aborted before server.connected"))
  }

  if (
    !isPlainRecord(endpoint) ||
    typeof endpoint.url !== "string" ||
    endpoint.url.trim().length === 0 ||
    (endpoint.auth !== undefined &&
      (!isPlainRecord(endpoint.auth) ||
        endpoint.auth.type !== "basic" ||
        typeof endpoint.auth.username !== "string" ||
        typeof endpoint.auth.password !== "string"))
  ) {
    return Promise.reject(new Error("invalid work event endpoint configuration"))
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(endpoint.url)
  } catch {
    return Promise.reject(new Error("invalid work event endpoint URL"))
  }
  if (
    (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
    parsedUrl.username.length > 0 ||
    parsedUrl.password.length > 0
  ) {
    return Promise.reject(new Error("invalid work event endpoint URL"))
  }

  const encodedBasic =
    endpoint.auth === undefined
      ? undefined
      : btoa(`${endpoint.auth.username}:${endpoint.auth.password}`)

  const secrets = [
    endpoint.url,
    parsedUrl.href,
    parsedUrl.origin,
    parsedUrl.host,
    endpoint.auth?.username ?? "",
    endpoint.auth?.password ?? "",
    encodedBasic ?? "",
  ].filter((item) => item.length > 0)

  const controller = new AbortController()
  const fetchFn = options.fetch ?? globalThis.fetch
  const cancelPromises = new Set<Promise<void>>()

  const registerCancel = (promise: Promise<void>) => {
    cancelPromises.add(promise)
  }

  let closedByOwner = false
  let ready = false
  let readySettled = false
  let establishedReported = false
  let disconnectReported = false
  let sourceEnded = false
  let closePromise: Promise<void> | undefined

  const onExternalAbort = () => {
    closedByOwner = true
    controller.abort()
  }
  options.signal.addEventListener("abort", onExternalAbort, { once: true })

  let resolveReady!: (sub: NativeWorkEventSubscription) => void
  let rejectReady!: (err: Error) => void
  const readyPromise = new Promise<NativeWorkEventSubscription>((resolve, reject) => {
    resolveReady = (sub) => {
      if (readySettled) return
      readySettled = true
      resolve(sub)
    }
    rejectReady = (err) => {
      if (readySettled) return
      readySettled = true
      reject(err)
    }
  })

  const subscription: NativeWorkEventSubscription = {
    close(): Promise<void> {
      if (closePromise === undefined) {
        closedByOwner = true
        controller.abort()
        closePromise = pumpPromise.then(
          () => undefined,
          () => undefined,
        )
      }
      return closePromise
    },
  }

  const sourceEnd = (): void => {
    sourceEnded = true
    if (ready && !closedByOwner && !options.signal.aborted && !disconnectReported) {
      disconnectReported = true
      options.onDisconnect(new Error("work event stream ended unexpectedly"))
    }
  }

  const safeFetch: typeof globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ): Promise<Response> => {
      let response: Response
      try {
        response = await fetchFn(input, {
          ...init,
          redirect: "manual",
        })
      } catch (cause) {
        throw sanitizeError(cause, secrets)
      }

      const wrapped =
        response.body === null
          ? undefined
          : wrapResponseBody(
              response.body,
              init?.signal ?? undefined,
              registerCancel,
              sourceEnd,
            )

      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        await wrapped?.cancelOnce()
        throw new Error(`work event stream rejected redirect: HTTP ${response.status}`)
      }

      if (response.status !== 200) {
        await wrapped?.cancelOnce()
        throw new Error(`work event stream failed: HTTP ${response.status}`)
      }

      if (wrapped === undefined) {
        return response
      }

      return new Response(wrapped.stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    },
    { preconnect: () => {} },
  )

  const headers: Record<string, string> =
    encodedBasic === undefined ? {} : { authorization: `Basic ${encodedBasic}` }

  const client = OpenCode.make({
    baseUrl: endpoint.url,
    fetch: safeFetch,
    headers,
  })

  const cleanupResources = async (iterator: AsyncIterator<OpenCodeEvent> | undefined): Promise<void> => {
    options.signal.removeEventListener("abort", onExternalAbort)
    controller.abort()
    try {
      await iterator?.return?.()
    } catch {
      // ignore iterator return errors during teardown
    }
    if (cancelPromises.size > 0) {
      await Promise.allSettled(Array.from(cancelPromises))
    }
  }

  const pumpPromise = (async () => {
    let iterator: AsyncIterator<OpenCodeEvent> | undefined
    try {
      iterator = client.event.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
      while (!controller.signal.aborted) {
        const step = await iterator.next()
        if (step.done) {
          if (closedByOwner || options.signal.aborted || controller.signal.aborted) {
            if (!ready) {
              throw new Error("work event subscription aborted before server.connected")
            }
            break
          }
          if (!ready) {
            throw new Error("work event stream ended before server.connected")
          }
          throw new Error("work event stream ended unexpectedly")
        }

        const raw: unknown = step.value
        if (!ready) {
          if (closedByOwner || options.signal.aborted || controller.signal.aborted) {
            throw new Error("work event subscription aborted before server.connected")
          }
          if (!isValidServerConnected(raw)) {
            throw new Error("work event stream expected server.connected handshake")
          }
          if (!establishedReported) {
            establishedReported = true
            options.onEstablished?.()
          }
          if (sourceEnded) throw new Error("work event stream ended before usable server.connected")
          ready = true
          resolveReady(subscription)
          continue
        }

        if (closedByOwner || options.signal.aborted || controller.signal.aborted) {
          break
        }
        if (!isValidPublicEvent(raw)) {
          throw new Error("work event stream received malformed event payload")
        }
        if (raw.type === "server.connected") {
          continue
        }
        // The SDK owns decoding and its public union type; our guard only
        // establishes the envelope, not every variant's payload contract.
        options.onEvent(step.value)
      }
    } catch (err) {
      // Publish loss of custody before asynchronous disposal. A ready
      // consumer must not post a new ask through an already-dead handle.
      if (ready && !closedByOwner && !options.signal.aborted && !disconnectReported) {
        disconnectReported = true
        options.onDisconnect(sanitizeError(err, secrets))
      }
      if (!ready) {
        const preReadyErr =
          closedByOwner || options.signal.aborted
            ? new Error("work event subscription aborted before server.connected")
            : sanitizeError(err, secrets)
        rejectReady(preReadyErr)
        return
      }
    } finally {
      await cleanupResources(iterator)
      if (!readySettled) {
        rejectReady(new Error("work event subscription aborted before server.connected"))
      }
    }
  })()

  return readyPromise
}
