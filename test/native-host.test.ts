import { expect, test } from "bun:test"
import { createNativeHostResolver, MALFORMED_RESPONSE } from "../src/opencode/native-host"
import type { SessionRow } from "../src/opencode/native-host"

const CALLER = { sessionID: "ses_parent0000000001", directory: "/repo/alpha" }

interface RecordedCall {
  readonly url: string
  readonly init?: RequestInit
}

const fetchFixture = (
  handler: (url: string) => { status: number; body: unknown },
): { fetchFn: typeof fetch; calls: RecordedCall[] } => {
  const calls: RecordedCall[] = []
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const { status, body } = handler(url)
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  return { fetchFn, calls }
}

const callerRow = (directory = CALLER.directory): SessionRow => ({
  id: CALLER.sessionID,
  agent: "build",
  time: { created: 1, updated: 1 },
  location: { directory },
})

const childRow = (id: string): SessionRow => ({
  id,
  parentID: CALLER.sessionID,
  agent: "devin-delegate",
  title: `child ${id}`,
  time: { created: 2, updated: 5 },
  location: { directory: CALLER.directory },
})

test("native-host env pin scopes membership to parentID+order+limit and uses Basic auth", async () => {
  const { fetchFn, calls } = fetchFixture((url) =>
    url.includes("/api/session?")
      ? { status: 200, body: { data: [childRow("ses_c1")], cursor: {} } }
      : { status: 200, body: { data: callerRow() } },
  )
  const resolve = createNativeHostResolver({
    env: { ND_HOST_API: "http://127.0.0.1:49180/", OPENCODE_PASSWORD: "pw123" },
    fetch: fetchFn,
    discover: async () => {
      throw new Error("discover must not run when ND_HOST_API pins the endpoint")
    },
  })
  const client = await resolve()
  expect(client).toBeDefined()
  const listed = await client!.sessionList({ parentID: CALLER.sessionID, order: "desc", limit: 200 })
  expect(listed.data.map((row) => row.id)).toEqual(["ses_c1"])
  await client!.sessionGet(CALLER.sessionID)

  const listCall = calls.find((call) => call.url.includes("/api/session?"))!
  const url = new URL(listCall.url)
  expect(url.pathname).toBe("/api/session")
  expect(url.searchParams.get("parentID")).toBe(CALLER.sessionID)
  expect(url.searchParams.get("order")).toBe("desc")
  expect(url.searchParams.get("limit")).toBe("200")
  expect(url.searchParams.has("directory")).toBe(false)
  expect(url.searchParams.has("cursor")).toBe(false)
  expect(url.searchParams.has("project")).toBe(false)
  expect(listCall.init?.redirect).toBe("manual")
  expect((listCall.init?.headers as Record<string, string>).authorization).toBe(`Basic ${btoa("opencode:pw123")}`)
})

test("native-host discover accepts the same-service endpoint and sanitizes failures", async () => {
  const { fetchFn, calls } = fetchFixture((url) =>
    url.includes("/api/session?")
      ? { status: 200, body: { data: [], cursor: {} } }
      : { status: 200, body: { data: callerRow() } },
  )
  const client = await createNativeHostResolver({
    env: {},
    fetch: fetchFn,
    discover: async () => ({ url: "http://127.0.0.1:50001", auth: { type: "basic", username: "opencode", password: "disc" } }),
  })()
  expect((await client!.sessionList({ parentID: CALLER.sessionID, order: "desc", limit: 200 })).data).toEqual([])
  const listCall = calls.find((call) => call.url.includes("/api/session?"))!
  expect((listCall.init?.headers as Record<string, string>).authorization).toBe(`Basic ${btoa("opencode:disc")}`)

  expect(await createNativeHostResolver({ env: {}, discover: async () => undefined })()).toBeUndefined()

  const failing = await createNativeHostResolver({
    env: { ND_HOST_API: "http://internal.invalid:9999", OPENCODE_PASSWORD: "hunter2" },
    fetch: (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch,
  })()
  let failure: unknown
  try { await failing!.sessionGet(CALLER.sessionID) } catch (error) { failure = error }
  expect(failure).toBeInstanceOf(Error)
  expect(String(failure)).not.toContain("internal.invalid")
  expect(String(failure)).not.toContain("hunter2")

  const missing = await createNativeHostResolver({
    env: { ND_HOST_API: "http://127.0.0.1:3" },
    fetch: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
  })()
  expect(await missing!.sessionGet("ses_any")).toBeUndefined()

  const malformed = await createNativeHostResolver({
    env: { ND_HOST_API: "http://127.0.0.1:49181" },
    fetch: (async () => new Response(JSON.stringify({ data: { id: 123 } }), { status: 200 })) as unknown as typeof fetch,
  })()
  await expect(malformed!.sessionGet("ses_bad")).rejects.toHaveProperty("name", MALFORMED_RESPONSE)
})
