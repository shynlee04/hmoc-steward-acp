import { describe, expect, test } from "bun:test"
import type { OpenCodeEvent } from "@opencode/client"
import type { DiscoveredEndpoint } from "../src/opencode/native-host"
import { consentPostErrorCode } from "../src/opencode/host-permission"
import { openNativeWorkEvents } from "../src/delegation/work-events"
import { testToken } from "./support/test-tokens"

const encoder = new TextEncoder()

const asFetch = (
  fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch => Object.assign(fn, { preconnect: () => {} }) as typeof globalThis.fetch

const sseFrame = (payload: unknown): Uint8Array =>
  encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)

const connectedEvent = {
  id: "evt_connected_1",
  type: "server.connected",
  data: {},
} as const

const permissionRepliedEvent = {
  id: "evt_reply_1",
  created: 1760000000000,
  type: "permission.replied",
  data: {
    sessionID: "ses_child_1",
    requestID: "per_req_1",
    reply: "once",
  },
} as const

const permissionAskedEvent = {
  id: "evt_ask_1",
  created: 1760000000001,
  type: "permission.asked",
  data: {
    id: "per_req_2",
    sessionID: "ses_other_2",
    action: "bash",
    resources: ["echo hi"],
  },
} as const

interface ControlledSseStream {
  readonly stream: ReadableStream<Uint8Array>
  readonly enqueueRaw: (chunk: string) => void
  readonly enqueueEvent: (payload: unknown) => void
  readonly closeSource: () => void
  readonly errorSource: (err: unknown) => void
  readonly cancelCount: () => number
  readonly pullCount: () => number
}

const createControlledSseStream = (initialChunks: readonly Uint8Array[] = []): ControlledSseStream => {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
  let cancelled = 0
  let pulls = 0
  let pendingPullResolve: (() => void) | undefined

  const releasePendingPull = () => {
    const resolve = pendingPullResolve
    pendingPullResolve = undefined
    resolve?.()
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
      for (const chunk of initialChunks) {
        controller.enqueue(chunk)
      }
    },
    pull() {
      pulls += 1
      return new Promise<void>((resolve) => {
        pendingPullResolve = resolve
      })
    },
    cancel() {
      cancelled += 1
      releasePendingPull()
    },
  })

  return {
    stream,
    enqueueRaw(chunk: string) {
      controllerRef?.enqueue(encoder.encode(chunk))
      releasePendingPull()
    },
    enqueueEvent(payload: unknown) {
      controllerRef?.enqueue(sseFrame(payload))
      releasePendingPull()
    },
    closeSource() {
      controllerRef?.close()
      releasePendingPull()
    },
    errorSource(err: unknown) {
      controllerRef?.error(err)
      releasePendingPull()
    },
    cancelCount: () => cancelled,
    pullCount: () => pulls,
  }
}

const endpoint: DiscoveredEndpoint = {
  url: "http://127.0.0.1:4096",
  auth: {
    type: "basic",
    username: "opencode",
    password: "pw123",
  },
}

describe("MH-23 work-events foundation (openNativeWorkEvents)", () => {
  test("stays pending after HTTP 200 headers until server.connected, then forwards subsequent events", async () => {
    const sse = createControlledSseStream()
    const events: OpenCodeEvent[] = []
    const disconnects: unknown[] = []
    const ac = new AbortController()

    let headersResolved = false
    const readyPromise = openNativeWorkEvents(endpoint, {
      signal: ac.signal,
      onEvent: (event) => events.push(event),
      onDisconnect: (err) => disconnects.push(err),
      fetch: asFetch(async () => {
        headersResolved = true
        return new Response(sse.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        })
      }),
    })

    let settled = false
    void readyPromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    await new Promise((r) => setTimeout(r, 20))
    expect(headersResolved).toBe(true)
    expect(settled).toBe(false)

    sse.enqueueEvent(connectedEvent)
    const sub = await readyPromise
    expect(settled).toBe(true)
    expect(events).toHaveLength(0)

    sse.enqueueEvent(permissionRepliedEvent)
    await new Promise((r) => setTimeout(r, 15))
    expect(events).toEqual([permissionRepliedEvent as unknown as OpenCodeEvent])
    expect(disconnects).toHaveLength(0)

    await sub.close()
    expect(sse.cancelCount()).toBe(1)
    expect(disconnects).toHaveLength(0)
  })

  test("does not lose an immediate permission.replied delivered in the same chunk/turn as server.connected", async () => {
    const combinedChunk = encoder.encode(
      `data: ${JSON.stringify(connectedEvent)}\n\ndata: ${JSON.stringify(permissionRepliedEvent)}\n\n`,
    )
    const sse = createControlledSseStream([combinedChunk])
    const events: OpenCodeEvent[] = []
    const disconnects: unknown[] = []
    const ac = new AbortController()
    let received!: () => void
    const delivered = new Promise<void>((resolve) => { received = resolve })

    const sub = await openNativeWorkEvents(endpoint, {
      signal: ac.signal,
      onEvent: (event) => { events.push(event); received() },
      onDisconnect: (err) => disconnects.push(err),
      fetch: asFetch(async () =>
        new Response(sse.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    })

    await delivered
    expect(events).toEqual([permissionRepliedEvent as unknown as OpenCodeEvent])
    expect(disconnects).toHaveLength(0)

    await sub.close()
    expect(sse.cancelCount()).toBe(1)
  })

  test("MH-23 F7: readiness is the decoded handshake, not a busy upstream becoming idle", async () => {
    const count = 500
    const sse = createControlledSseStream([sseFrame(connectedEvent),
      ...Array.from({ length: count }, (_, index) => sseFrame({ ...permissionRepliedEvent, id: `evt_busy_${index}` }))])
    let events = 0
    let received!: () => void
    const allDelivered = new Promise<void>((resolve) => { received = resolve })
    const sub = await openNativeWorkEvents(endpoint, {
      signal: new AbortController().signal,
      onEvent: () => { if (++events === count) received() },
      onDisconnect: () => {},
      fetch: asFetch(async () => new Response(sse.stream, { headers: { "content-type": "text/event-stream" } })),
    })
    const deliveredAtReady = events
    await allDelivered
    await sub.close()
    expect(deliveredAtReady).toBeLessThan(count)
    expect(events).toBe(count)
    expect(sse.cancelCount()).toBe(1)
  })

  test("preserves unrelated decoded public events verbatim without fabrication", async () => {
    const sse = createControlledSseStream([sseFrame(connectedEvent)])
    const events: OpenCodeEvent[] = []
    const ac = new AbortController()

    const sub = await openNativeWorkEvents(
      { url: "http://127.0.0.1:4096" },
      {
        signal: ac.signal,
        onEvent: (event) => events.push(event),
        onDisconnect: () => {},
        fetch: asFetch(async () =>
          new Response(sse.stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      },
    )

    sse.enqueueEvent(permissionAskedEvent)
    sse.enqueueEvent(permissionRepliedEvent)
    await new Promise((r) => setTimeout(r, 15))

    expect(events).toEqual([
      permissionAskedEvent as unknown as OpenCodeEvent,
      permissionRepliedEvent as unknown as OpenCodeEvent,
    ])
    await sub.close()
  })

  test("close() and external signal abort cancel a blocked reader promptly and idempotently without onDisconnect", async () => {
    const sse1 = createControlledSseStream([sseFrame(connectedEvent)])
    const disconnects1: unknown[] = []
    const ac1 = new AbortController()

    const sub1 = await openNativeWorkEvents(endpoint, {
      signal: ac1.signal,
      onEvent: () => {},
      onDisconnect: (err) => disconnects1.push(err),
      fetch: asFetch(async () =>
        new Response(sse1.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    })

    expect(sse1.pullCount()).toBeGreaterThanOrEqual(1)

    await Promise.all([sub1.close(), sub1.close()])
    ac1.abort()
    await sub1.close()
    expect(sse1.cancelCount()).toBe(1)
    expect(disconnects1).toHaveLength(0)

    const sse2 = createControlledSseStream([sseFrame(connectedEvent)])
    const disconnects2: unknown[] = []
    const ac2 = new AbortController()

    const sub2 = await openNativeWorkEvents(endpoint, {
      signal: ac2.signal,
      onEvent: () => {},
      onDisconnect: (err) => disconnects2.push(err),
      fetch: asFetch(async () =>
        new Response(sse2.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    })

    ac2.abort()
    await sub2.close()
    expect(sse2.cancelCount()).toBe(1)
    expect(disconnects2).toHaveLength(0)
  })

  test("abort before server.connected rejects without orphan or onDisconnect", async () => {
    let fetchCalls = 0
    const preAborted = new AbortController()
    preAborted.abort()
    const disconnects: unknown[] = []

    await expect(
      openNativeWorkEvents(endpoint, {
        signal: preAborted.signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async () => {
          fetchCalls += 1
          throw new Error("should not be called")
        }),
      }),
    ).rejects.toThrow(/aborted/i)
    expect(fetchCalls).toBe(0)
    expect(disconnects).toHaveLength(0)

    const sse = createControlledSseStream()
    const midAbort = new AbortController()
    const pendingReady = openNativeWorkEvents(endpoint, {
      signal: midAbort.signal,
      onEvent: () => {},
      onDisconnect: (err) => disconnects.push(err),
      fetch: asFetch(async () =>
        new Response(sse.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    })

    await new Promise((r) => setTimeout(r, 15))
    midAbort.abort()
    await expect(pendingReady).rejects.toThrow(/aborted/i)
    expect(sse.cancelCount()).toBe(1)
    expect(disconnects).toHaveLength(0)
  })

  test("forces redirect:'manual', preserves Basic auth on primary request only, and fails redirects/HTTP errors/malformed frames without leaking secrets", async () => {
    const seenRequests: Array<{ url: string; redirect?: RequestRedirect; authHeader: string | null; hasSignal: boolean }> = []
    const redirectSse = createControlledSseStream([sseFrame(connectedEvent)])
    const disconnects: unknown[] = []

    await expect(
      openNativeWorkEvents(endpoint, {
        signal: new AbortController().signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async (input, init) => {
          const headers = new Headers(init?.headers)
          seenRequests.push({
            url: String(input),
            redirect: init?.redirect,
            authHeader: headers.get("authorization"),
            hasSignal: init?.signal instanceof AbortSignal,
          })
          return new Response(redirectSse.stream, {
            status: 302,
            headers: {
              location: "http://evil.example.test/api/event",
              "content-type": "text/event-stream",
            },
          })
        }),
      }),
    ).rejects.toThrow(/redirect/i)

    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0]?.redirect).toBe("manual")
    expect(seenRequests[0]?.authHeader).toBe(`Basic ${btoa("opencode:pw123")}`)
    expect(seenRequests[0]?.hasSignal).toBe(true)
    expect(redirectSse.cancelCount()).toBe(1)
    expect(disconnects).toHaveLength(0)

    const httpFailSse = createControlledSseStream()
    await expect(
      openNativeWorkEvents(endpoint, {
        signal: new AbortController().signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async () =>
          new Response(httpFailSse.stream, {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
        ),
      }),
    ).rejects.toThrow(/work event stream failed: HTTP 401/)
    expect(httpFailSse.cancelCount()).toBe(1)

    const wrongContentTypeSse = createControlledSseStream([sseFrame(connectedEvent)])
    await expect(
      openNativeWorkEvents(endpoint, {
        signal: new AbortController().signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async () =>
          new Response(wrongContentTypeSse.stream, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      }),
    ).rejects.toThrow(/UnsupportedContentType/)
    expect(wrongContentTypeSse.cancelCount()).toBe(1)

    const malformedSse = createControlledSseStream([encoder.encode("data: {not-valid-json\n\n")])
    await expect(
      openNativeWorkEvents(endpoint, {
        signal: new AbortController().signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async () =>
          new Response(malformedSse.stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      }),
    ).rejects.toThrow(/MalformedResponse/)
    expect(malformedSse.cancelCount()).toBe(1)

    const wrongFirstEventSse = createControlledSseStream([sseFrame(permissionRepliedEvent)])
    await expect(
      openNativeWorkEvents(endpoint, {
        signal: new AbortController().signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async () =>
          new Response(wrongFirstEventSse.stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      }),
    ).rejects.toThrow(/server\.connected/i)
    expect(wrongFirstEventSse.cancelCount()).toBe(1)

    const eofBeforeConnectedSse = new ReadableStream<Uint8Array>({
      start(c) {
        c.close()
      },
    })
    await expect(
      openNativeWorkEvents(endpoint, {
        signal: new AbortController().signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async () =>
          new Response(eofBeforeConnectedSse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      }),
    ).rejects.toThrow(/before server\.connected/i)

    let caughtSecretError: unknown
    try {
      await openNativeWorkEvents(endpoint, {
        signal: new AbortController().signal,
        onEvent: () => {},
        onDisconnect: (err) => disconnects.push(err),
        fetch: asFetch(async () => {
          throw new Error(
            `connect failed to ${endpoint.url} with user opencode and password pw123`,
          )
        }),
      })
    } catch (err) {
      caughtSecretError = err
    }
    const serializedErr = `${String(caughtSecretError)} ${JSON.stringify(caughtSecretError)}`
    expect(serializedErr).not.toContain("127.0.0.1:4096")
    expect(serializedErr).not.toContain("pw123")
    expect(serializedErr).not.toContain(btoa("opencode:pw123"))
    expect(disconnects).toHaveLength(0)
  })

  test("unexpected source EOF or stream error after server.connected invokes onDisconnect exactly once with no reconnect", async () => {
    let eofFetchCalls = 0
    const eofSse = createControlledSseStream([sseFrame(connectedEvent)])
    const eofDisconnects: unknown[] = []

    const subEof = await openNativeWorkEvents(endpoint, {
      signal: new AbortController().signal,
      onEvent: () => {},
      onDisconnect: (err) => eofDisconnects.push(err),
      fetch: asFetch(async () => {
        eofFetchCalls += 1
        return new Response(eofSse.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      }),
    })

    eofSse.closeSource()
    await new Promise((r) => setTimeout(r, 20))
    expect(eofDisconnects).toHaveLength(1)
    expect(eofFetchCalls).toBe(1)
    await subEof.close()
    expect(eofDisconnects).toHaveLength(1)

    let errFetchCalls = 0
    const errSse = createControlledSseStream([sseFrame(connectedEvent)])
    const errDisconnects: unknown[] = []

    const subErr = await openNativeWorkEvents(endpoint, {
      signal: new AbortController().signal,
      onEvent: () => {},
      onDisconnect: (err) => errDisconnects.push(err),
      fetch: asFetch(async () => {
        errFetchCalls += 1
        return new Response(errSse.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      }),
    })

    errSse.errorSource(new Error("socket reset by peer"))
    await new Promise((r) => setTimeout(r, 20))
    expect(errDisconnects).toHaveLength(1)
    expect(errFetchCalls).toBe(1)
    await subErr.close()
    expect(errDisconnects).toHaveLength(1)
  })

  test("a coded fetch failure keeps its allowlisted cause code through sanitization and never leaks secrets or unknown fields", async () => {
    const secretEndpoint: DiscoveredEndpoint = {
      url: "http://127.0.0.1:4319",
      auth: { type: "basic", username: "nd-user", password: testToken("nd-pass", "-s3cret") },
    }
    const throwing = (message: string, code: string) =>
      asFetch(async () => {
        throw Object.assign(new Error(message), { code })
      })
    const carrierText = (value: unknown): string => {
      const error = value as { message?: unknown; code?: unknown; cause?: unknown }
      const nested =
        typeof error.cause === "object" && error.cause !== null
          ? (error.cause as { message?: unknown; code?: unknown })
          : undefined
      return [error.message, error.code, nested?.message, nested?.code]
        .filter((part): part is string => typeof part === "string")
        .join(" ")
    }
    const carrierCodes = (value: unknown): string[] => {
      const error = value as { code?: unknown; cause?: unknown }
      const nested =
        typeof error.cause === "object" && error.cause !== null
          ? (error.cause as { code?: unknown })
          : undefined
      return [error.code, nested?.code].filter((part): part is string => typeof part === "string")
    }

    const known = await openNativeWorkEvents(secretEndpoint, {
      signal: new AbortController().signal,
      onEvent: () => {},
      onDisconnect: () => {},
      fetch: throwing(
        "connect failed http://127.0.0.1:4319 nd-user nd-pass-s3cret",
        "ECONNREFUSED",
      ),
    }).catch((error: unknown) => error)

    expect(consentPostErrorCode(known)).toBe("ECONNREFUSED")
    expect(carrierCodes(known)).toContain("ECONNREFUSED")
    expect(carrierText(known)).not.toContain("nd-pass-s3cret")
    expect(carrierText(known)).not.toContain("nd-user")
    expect(carrierText(known)).not.toContain("127.0.0.1:4319")

    const unknown = await openNativeWorkEvents(secretEndpoint, {
      signal: new AbortController().signal,
      onEvent: () => {},
      onDisconnect: () => {},
      fetch: throwing("boom nd-pass-s3cret CERT_leak", "CERT_leak"),
    }).catch((error: unknown) => error)

    expect(consentPostErrorCode(unknown)).toBeUndefined()
    expect(carrierCodes(unknown)).not.toContain("CERT_leak")
    expect(carrierText(unknown)).not.toContain("nd-pass-s3cret")
    expect(carrierText(unknown)).not.toContain("nd-user")
    expect(carrierText(unknown)).not.toContain("127.0.0.1:4319")
  })
})
