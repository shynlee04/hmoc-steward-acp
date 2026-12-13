import { expect, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdtempSync } from "node:fs"
import plugin, { createStewardAcpPlugin } from "../index"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import { admitHostDouble } from "./support/plugin-host"

type Context = Parameters<typeof plugin.setup>[0]
type RetryEvent = Parameters<Parameters<Context["session"]["hook"]>[1]>[0]

const hostDouble = () => {
  const hooks: Array<{ name: string; callback: (event: RetryEvent) => void; scope?: { providerID?: string } }> = []
  const languages = new Map<string, LanguageModelV3>()
  const registration = { dispose: async () => {} }
  const context = {
    app: { version: "2.0.25" }, location: { directory: mkdtempSync(join(tmpdir(), "ndrh-")) }, options: {},
    storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    tool: {
      transform: async (callback: (editor: unknown) => void) => { callback({ get: () => ({ input: { type: "object" }, output: { type: "object" }, execute: async () => ({}) }), add: () => {} }); return registration },
      hook: async () => registration,
    },
    provider: { transform: async (callback: (editor: unknown) => void) => { callback({ get: () => undefined, add: () => {} }); return registration }, get: async () => ({ data: undefined }) },
    model: { list: async () => ({ data: [] }) },
    agent: {
      transform: async (callback: (editor: unknown) => void) => { callback({ get: () => undefined, update: (_id: string, mutate: (row: object) => void) => mutate({}) }); return registration },
      get: async () => ({ data: undefined }),
      list: async () => ({ data: [] }),
    },
    aisdk: { hook: async (_name: string, callback: (event: { language?: LanguageModelV3 }) => void, scope?: { providerID?: string }) => {
      const event: { language?: LanguageModelV3 } = {}
      callback(event)
      if (event.language !== undefined && scope?.providerID !== undefined) languages.set(scope.providerID, event.language)
      return registration
    } }, command: {},
    session: {
      hook: async (name: string, callback: (event: RetryEvent) => void, scope?: { providerID?: string }) => { hooks.push({ name, callback, scope }); return registration },
      get: async () => { throw new Error("session not found") },
    },
    event: { subscribe: ({ signal }: { signal: AbortSignal }) => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ done: true }), { once: true })) }) }) },
  } as unknown as Context
  admitHostDouble(context)
  return { context, hooks, language: () => languages.get("devin") }
}

test("ND-22 registers a provider-scoped typed host retry veto, leaving ordinary providers untouched", async () => {
  const { context, hooks } = hostDouble()
  const cleanup = await plugin.setup(context)
  try {
    const veto = hooks.find((hook) => hook.name === "retry")
    expect(veto).toBeDefined()
    expect(veto?.scope).toEqual({ providerID: "devin" })
    for (const providerID of ["devin", "ordinary"]) {
      const event: { model: { providerID: string }; decision: { retry: false } | { retry: true; delay: number } } = { model: { providerID }, decision: { retry: true, delay: 999 } }
      for (const hook of hooks.filter((hook) => hook.name === "retry" && hook.scope?.providerID === providerID)) {
        hook.callback(event as RetryEvent)
      }
      expect(event.decision).toEqual(providerID === "devin" ? { retry: false } : { retry: true, delay: 999 })
    }
  } finally { await cleanup?.() }
})

test("ND-22 the plugin factory needs no retry configuration and registers the native driver", async () => {
  const host = hostDouble()
  const configured = createStewardAcpPlugin()
  const cleanup = await configured.setup(host.context)
  try {
    const language = host.language()
    expect(language).toBeDefined()
    if (language === undefined) return
    expect(language.provider).toBe("devin")
    expect(language.modelId).toBe("nd-delegate")
  } finally { await cleanup?.() }
})
