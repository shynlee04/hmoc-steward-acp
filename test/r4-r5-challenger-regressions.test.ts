import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpError } from "../src/acp"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { prepareProfileEngine, type PreparedEngineLaunch } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { cursorProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { createNativeDelegationDriver, type CanonicalHarnessSession } from "../src/opencode/plugin"
import { NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/provider-adapter"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { copilotDialect } from "../src/wire-dialect"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage } from "./support/plugin-host"

const tempDirs: string[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("R4/R5 Challenger regression probes", () => {
  test("BUG-1 (R4): harness-scoped GITHUB_TOKEN on github-copilot and CURSOR_API_KEY on cursor reach their own spawn env without leaking to siblings", async () => {
    const dir = makeTempDir("r4-env-delivery-")
    const envOutDir = join(dir, "env-out")
    mkdirSync(envOutDir, { recursive: true })

    const storage = hostStorage()
    const secretStore = createMemorySecretStore()
    const settingsStore = createProviderSettingsStore({ storage, secretStore })

    await settingsStore.setEnv({ kind: "global" }, { kind: "harness", harnessId: "github-copilot" }, "GITHUB_TOKEN", "test-copilot-gh-val", true)
    await settingsStore.setEnv({ kind: "global" }, { kind: "harness", harnessId: "cursor" }, "CURSOR_API_KEY", "test-cursor-key-val", true)

    const capturedByHarness = new Map<string, Record<string, unknown>>()
    for (const profile of [githubCopilotProfile, cursorProfile, devinProfile, antigravityProfile]) {
      const extra = await settingsStore.resolveHarnessEnv(profile.id)
      const wrapper = join(dir, `acp-${profile.id}`)
      const outFile = join(envOutDir, `${profile.id}.json`)
      writeFileSync(
        wrapper,
        `#!/usr/bin/env node
const fs = require("fs");
const readline = require("readline");
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
    }
  } catch {}
});
`,
      )
      chmodSync(wrapper, 0o755)

      const ambientLeakVal = "ambient-gh-leak"
      const prepared = prepareProfileEngine(
        profile,
        () => ({ optionBin: wrapper }),
        { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GITHUB_TOKEN: ambientLeakVal },
        () => extra,
      )
      const acp = await prepared({ cwd: dir, events: {} }).spawn()
      await acp.close()
      const parsed: unknown = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : {}
      capturedByHarness.set(profile.id, isRecord(parsed) ? parsed : {})
    }

    // Sibling isolation: neither Devin nor Antigravity may receive Copilot/Cursor tokens.
    expect(capturedByHarness.get("devin")?.["GITHUB_TOKEN"]).toBeUndefined()
    expect(capturedByHarness.get("devin")?.["CURSOR_API_KEY"]).toBeUndefined()
    expect(capturedByHarness.get("antigravity")?.["GITHUB_TOKEN"]).toBeUndefined()
    expect(capturedByHarness.get("antigravity")?.["CURSOR_API_KEY"]).toBeUndefined()
    expect(capturedByHarness.get("cursor")?.["GITHUB_TOKEN"]).toBeUndefined()
    expect(capturedByHarness.get("github-copilot")?.["CURSOR_API_KEY"]).toBeUndefined()

    // Harness-scoped delivery: each harness must actually receive its own explicitly configured credential.
    expect(capturedByHarness.get("github-copilot")?.["GITHUB_TOKEN"]).toBe("test-copilot-gh-val")
    expect(capturedByHarness.get("cursor")?.["CURSOR_API_KEY"]).toBe("test-cursor-key-val")
  })

  test("BUG-2 (R4): refreshCache repopulates cachedHarnessEnv after restart even when no provider overrides were saved", async () => {
    const dir = makeTempDir("r4-env-restart-")
    const storage = hostStorage()
    const secretStore = createMemorySecretStore()

    const storeBeforeRestart = createProviderSettingsStore({ storage, secretStore })
    await storeBeforeRestart.setEnv(
      { kind: "global" },
      { kind: "harness", harnessId: "claude-acp" },
      "ANTHROPIC_API_KEY",
      "test-anthropic-persisted-val",
      true,
    )
    await storeBeforeRestart.setEnv(
      { kind: "global" },
      { kind: "shared-global" },
      "HTTP_PROXY",
      "http://127.0.0.1:8888",
      false,
    )

    const storeAfterRestart = createProviderSettingsStore({ storage, secretStore })
    await storeAfterRestart.refreshCache(dir)

    const expectedAnthropicVal = "test-anthropic-persisted-val"
    expect(storeAfterRestart.cachedHarnessEnv("claude-acp")).toEqual({
      HTTP_PROXY: "http://127.0.0.1:8888",
      ANTHROPIC_API_KEY: expectedAnthropicVal,
    })
  })

  test("BUG-3 (R5): github-copilot lost-session AcpError on session/load is terminal and does not stall in retry loop", async () => {
    const dir = makeTempDir("r5-copilot-lost-")
    const lostErr = new AcpError(-32002, "Session not found: abc", undefined, "session/load", copilotDialect)

    const stamp = {
      path: realPathOf(FAKE_BIN),
      version: "1.0.119",
      identity: readArtifactIdentity(realPathOf(FAKE_BIN)),
    }
    const storage = hostStorage()
    let engineIndex = 0
    let loadCalls = 0
    let retryWaits = 0

    const makeEngine = (idx: number): HarnessEngine => ({
      alive: true,
      newSession: async () => ({
        sessionId: `cp-ses-${idx}`,
        modes: {
          availableModes: [{ id: githubCopilotProfile.delegatedMode, name: githubCopilotProfile.delegatedMode }],
          currentModeId: githubCopilotProfile.delegatedMode,
        },
      }),
      loadSession: async () => {
        loadCalls += 1
        throw lostErr
      },
      listSessions: async () => ({ sessions: [] }),
      prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    })

    let currentEngine: HarnessEngine | undefined
    const driver = createNativeDelegationDriver({
      cwd: dir,
      storage,
      profile: githubCopilotProfile,
      sessionParentage: async () => ({ kind: "root" }),
      retryClock: {
        now: () => Date.now(),
        wait: async () => {
          retryWaits += 1
        },
      },
      openSession: async (): Promise<CanonicalHarnessSession> => {
        engineIndex += 1
        const eng = makeEngine(engineIndex)
        currentEngine = eng
        const client = createV1CanonicalClient(eng, "github-copilot")
        return {
          client,
          get alive() { return eng.alive },
          provenance: stamp,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => {
        throw new Error("unused")
      },
      prepareEngine: (): PreparedEngineLaunch => {
        throw new Error("unused")
      },
    })

    const ids = simulatedNativeIds(githubCopilotProfile.provider)
    try {
      // Turn 1: create and bind cp-ses-1.
      const res1 = await driver.doStream(
        ids.call(
          {
            headers: {
              "x-opencode-session-id": "ses_cp_lost_1",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            prompt: [{ role: "user", content: [{ type: "text", text: "first turn" }] }],
          },
          { ids: ["msg_1"] },
        ),
      )
      const r1 = res1.stream.getReader()
      while (!(await r1.read()).done) {}

      // Drop engine so Turn 2 must respawn and call session/load -> hits lostErr.
      if (currentEngine !== undefined) {
        Reflect.set(currentEngine, "alive", false)
      }
      const abortController = new AbortController()
      const timer = setTimeout(() => abortController.abort(new Error("stalled in retry loop")), 200)
      let turn2Error: unknown
      try {
        const res2 = await driver.doStream(
          ids.call(
            {
              headers: {
                "x-opencode-session-id": "ses_cp_lost_1",
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              },
              prompt: [
                { role: "user", content: [{ type: "text", text: "first turn" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "second turn" }] },
              ],
              abortSignal: abortController.signal,
            },
            { ids: ["msg_1", "msg_2", "msg_3"] },
          ),
        )
        const r2 = res2.stream.getReader()
        while (true) {
          const chunk = await r2.read()
          if (chunk.done) break
          if (chunk.value.type === "error") {
            turn2Error = chunk.value.error
            break
          }
        }
      } catch (err) {
        turn2Error = err
      } finally {
        clearTimeout(timer)
      }

      expect(loadCalls).toBe(1)
      expect(retryWaits).toBe(0)
      expect(turn2Error).toBeInstanceOf(Error)
      expect(turn2Error instanceof Error ? turn2Error.message : "").toContain("Session not found")
    } finally {
      await driver.close()
    }
  })
})
