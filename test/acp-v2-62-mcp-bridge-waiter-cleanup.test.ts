import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  cleanupLeftoverPoolBag,
  deferred,
  isRecord,
  openStagedBodyRequest,
  parseToolJson,
  postMcp,
  routeIdFromUrl,
  startBlockingExecBridge,
  startSimpleBridge,
  withTimeout,
} from "./support/acp-v2-62-pool-helpers"

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupLeftoverPoolBag()
})

describe("ACP-V2-62 Pass 2 A: MCP bridge detachable close waiters bounded cleanup", () => {
  test("bounded deterministic cleanup across normal, error, parse-error, SSE, and aborted settlements with prompt 404 close and healthy sibling", async () => {
    const sibling = await startSimpleBridge("waiterSib", { withCancel: true })
    cleanups.push(() => sibling.close())

    let failListAgents = false
    let failExec = false
    let blockList:
      | { readonly entered: ReturnType<typeof deferred<void>>; readonly release: ReturnType<typeof deferred<void>> }
      | undefined

    const target = await startSimpleBridge("waiterTarget", {
      withCancel: true,
      onListAgents: async () => {
        if (blockList !== undefined) {
          const gate = blockList
          gate.entered.resolve()
          await gate.release.promise
        }
        if (failListAgents) throw new Error("simulated-list-agents-error")
        return [{ id: "helper-waiterTarget", mode: "subagent", hidden: false }]
      },
      onExecute: async (input) => {
        if (failExec) throw new Error("simulated-exec-error")
        return { sessionID: "ses_ok_target", status: "running", output: `ok:${input.prompt}` }
      },
    })
    cleanups.push(() => target.close())

    // Observe Promise.then attachment fan-out and function-waiter Set lifecycle without public test APIs or GC.
    const thenCounts = new WeakMap<object, number>()
    let maxThenOnAnyPromise = 0
    const origThen = Promise.prototype.then
    const thenSpy = spyOn(Promise.prototype, "then").mockImplementation(function <
      TResult1 = unknown,
      TResult2 = never,
    >(
      this: Promise<unknown>,
      onFulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      const next = (thenCounts.get(this) ?? 0) + 1
      thenCounts.set(this, next)
      if (next > maxThenOnAnyPromise) maxThenOnAnyPromise = next
      return Reflect.apply(origThen, this, [onFulfilled, onRejected])
    })

    const waiterSets = new Set<Set<unknown>>()
    let waiterAdds = 0
    let peakWaiters = 0
    const origSetAdd = Set.prototype.add
    const setAddSpy = spyOn(Set.prototype, "add").mockImplementation(function (this: Set<unknown>, value: unknown) {
      const result = Reflect.apply(origSetAdd, this, [value])
      if (typeof value === "function") {
        waiterSets.add(this)
        waiterAdds += 1
        if (this.size > peakWaiters) peakWaiters = this.size
      }
      return result
    })
    cleanups.push(() => {
      thenSpy.mockRestore()
      setAddSpy.mockRestore()
    })

    const rounds = 16
    for (let i = 0; i < rounds; i += 1) {
      const ping = await postMcp(target.url, target.token, { jsonrpc: "2.0", id: `p-${i}`, method: "ping" })
      expect(ping.status).toBe(200)

      failListAgents = false
      const listOk = await postMcp(target.url, target.token, { jsonrpc: "2.0", id: `lo-${i}`, method: "tools/list", params: {} })
      expect(listOk.status).toBe(200)

      failListAgents = true
      const listErr = await postMcp(target.url, target.token, { jsonrpc: "2.0", id: `le-${i}`, method: "tools/list", params: {} })
      expect(listErr.status).toBe(200)
      failListAgents = false

      const parseErr = await postMcp(target.url, target.token, "{broken-json")
      expect(parseErr.status).toBe(200)
      expect(isRecord(parseErr.json) && isRecord(parseErr.json["error"]) && parseErr.json["error"]["code"] === -32700).toBe(true)

      failExec = i % 3 === 2
      const useSse = i % 3 === 1
      const callRes = await postMcp(
        target.url,
        target.token,
        {
          jsonrpc: "2.0",
          id: `c-${i}`,
          method: "tools/call",
          params: { name: "opencode_subagent", arguments: { agent: "helper-waiterTarget", prompt: `msg-${i}` } },
        },
        useSse ? { accept: "text/event-stream" } : undefined,
      )
      expect(callRes.status).toBe(200)
      if (useSse) {
        expect(callRes.contentType).toBe("text/event-stream; charset=utf-8")
      } else if (failExec) {
        expect(parseToolJson(callRes.json).isError).toBe(true)
      } else {
        expect(parseToolJson(callRes.json).isError).toBe(false)
      }
    }

    // Exercise client-aborted body settlement cleanup too.
    const partialBody = JSON.stringify({ jsonrpc: "2.0", id: "aborted", method: "ping" })
    for (let i = 0; i < 2; i += 1) {
      const staged = openStagedBodyRequest({
        port: target.port,
        path: `/mcp/${routeIdFromUrl(target.url)}`,
        token: target.token,
        firstChunk: partialBody.slice(0, 10),
        totalLength: Buffer.byteLength(partialBody),
      })
      await staged.sentFirstChunk
      await Bun.sleep(15)
      staged.abort()
      await staged.response.catch(() => undefined)
      await Bun.sleep(15)
    }

    // Proof 1: No single Promise retains O(N) reactions across the 80+ settled requests.
    expect(maxThenOnAnyPromise).toBeLessThanOrEqual(4)
    // Proof 2: Active close-waiter set stayed O(1) bounded and drained to 0 before close.
    expect(waiterSets.size).toBe(1)
    expect(waiterAdds).toBeGreaterThanOrEqual(rounds * 7)
    expect(peakWaiters).toBeLessThanOrEqual(2)
    const activeWaiters = [...waiterSets][0]!
    expect(activeWaiters.size).toBe(0)

    // Proof 3: Concurrent in-flight readBody + listAgents register 2 active waiters, notify/clear to 0 on close,
    // settle promptly with 404 close, tolerate late rejection without unhandled error, and keep live sibling healthy.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    cleanups.push(() => {
      process.off("unhandledRejection", onUnhandled)
    })

    const stalled = openStagedBodyRequest({
      port: target.port,
      path: `/mcp/${routeIdFromUrl(target.url)}`,
      token: target.token,
      firstChunk: partialBody.slice(0, 8),
      totalLength: Buffer.byteLength(partialBody),
    })
    cleanups.push(() => stalled.abort())
    await stalled.sentFirstChunk

    failListAgents = false
    const listGate = { entered: deferred<void>(), release: deferred<void>() }
    blockList = listGate
    const pendingList = postMcp(target.url, target.token, { jsonrpc: "2.0", id: "blocked-list", method: "tools/list", params: {} })
    await listGate.entered.promise
    await Bun.sleep(20)
    expect(activeWaiters.size).toBe(2)

    await target.close()
    await target.close()
    expect(activeWaiters.size).toBe(0)

    const [stalledRes, listRes] = await Promise.all([
      withTimeout(stalled.response, 1_000, "prompt 404 on stalled readBody"),
      withTimeout(pendingList, 1_000, "prompt 404 on pending listAgents"),
    ])
    expect(stalledRes.status).toBe(404)
    expect(stalledRes.connection?.toLowerCase()).toContain("close")
    expect(listRes.status).toBe(404)
    expect(isRecord(listRes.json) && listRes.json["error"] === "not_found").toBe(true)

    listGate.release.reject(new Error("late-rejection-after-route-close"))
    await Bun.sleep(20)
    expect(unhandled).toEqual([])
    expect(activeWaiters.size).toBe(0)

    thenSpy.mockRestore()
    setAddSpy.mockRestore()

    const sibJson = await postMcp(sibling.url, sibling.token, {
      jsonrpc: "2.0",
      id: "sib-json",
      method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-waiterSib", prompt: "ok-json" } },
    })
    const sibSse = await postMcp(
      sibling.url,
      sibling.token,
      {
        jsonrpc: "2.0",
        id: "sib-sse",
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "helper-waiterSib", prompt: "ok-sse" } },
      },
      { accept: "text/event-stream" },
    )
    expect(sibJson.status).toBe(200)
    expect(sibSse.status).toBe(200)
    expect(sibSse.contentType).toBe("text/event-stream; charset=utf-8")
  })

  test("preserves per-route cancellation isolation and SSE delivery with detachable waiters", async () => {
    const slotA = await startBlockingExecBridge("waiterCancelA", cleanups)
    const slotB = await startBlockingExecBridge("waiterCancelB", cleanups, { waitForRelease: true })

    const reqA = postMcp(slotA.bridge.url, slotA.bridge.token, {
      jsonrpc: "2.0",
      id: "ca",
      method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-waiterCancelA", prompt: "workA" } },
    })
    const reqB = postMcp(
      slotB.bridge.url,
      slotB.bridge.token,
      {
        jsonrpc: "2.0",
        id: "cb",
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "helper-waiterCancelB", prompt: "workB" } },
      },
      { accept: "text/event-stream" },
    )
    await Promise.all([slotA.entered, slotB.entered])

    slotA.bridge.cancelInFlight?.(new Error("parent-esc"))
    const resA = await withTimeout(reqA, 1_000, "cancelled route A response")
    expect(resA.status).toBe(200)
    expect(slotA.getState().abortCount).toBe(1)
    expect(slotB.getState().abortCount).toBe(0)

    slotB.release()
    const resB = await withTimeout(reqB, 1_000, "healthy sibling SSE response")
    expect(resB.status).toBe(200)
    expect(resB.contentType).toBe("text/event-stream; charset=utf-8")
    expect(resB.raw.startsWith("event: message\ndata: ")).toBe(true)
  })
})
