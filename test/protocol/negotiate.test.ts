import { describe, expect, test } from "bun:test"
import { CANONICAL_PROTOCOL_VERSION } from "../../src/protocol/canonical"
import type { CanonicalInitializeResponse } from "../../src/protocol/canonical"
import {
  V1_PROTOCOL_VERSION,
  classifyInitializeExchange,
  classifyV1InitializeExchange,
  selectConnection,
  v1InitializeRequest,
  v2InitializeRequest,
} from "../../src/protocol/negotiate"
import type {
  InitializeRefusalReason,
  InitializeTransportFault,
  InitializeVerdict,
  V1DowngradeEvidence,
} from "../../src/protocol/negotiate"

const client = { name: "hmoc-steward", version: "0.7.0" } as const
const request = v2InitializeRequest(client)

const classify = (value: unknown): InitializeVerdict =>
  classifyInitializeExchange({ request, observation: { kind: "frame", value } })

const classifyFault = (fault: InitializeTransportFault): InitializeVerdict =>
  classifyInitializeExchange({ request, observation: { kind: "transport-fault", fault } })

const validV2Frame = {
  jsonrpc: "2.0",
  id: 1,
  result: { protocolVersion: 2, info: { name: "peer", version: "1.0.0" } },
} as const

describe("initialize negotiation classification", () => {
  test("accepts a strict v2 response and normalizes SDK 2.12.0 CapabilityObject structures", () => {
    expect(
      classify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 2,
          info: { name: "peer", version: "1.0.0" },
          capabilities: {
            session: {
              prompt: { image: { _meta: { maxBytes: 1024 } } },
              mcp: { stdio: {}, http: { _meta: { version: 2 } } },
              delete: {},
            },
          },
        },
      }),
    ).toEqual({
      kind: "v2",
      response: {
        protocolVersion: 2,
        info: { name: "peer", version: "1.0.0" },
        capabilities: {
          session: {
            prompt: { image: { supported: true, _meta: { maxBytes: 1024 } }, audio: null, embeddedContext: null },
            mcp: { stdio: { supported: true }, http: { supported: true, _meta: { version: 2 } } },
            delete: true,
            additionalDirectories: false,
            systemPrompt: false,
          },
          auth: false,
        },
        authMethods: [],
      },
    })
  })

  test("rejects bare boolean v2 prompt or mcp capabilities as schema-mismatch", () => {
    expect(
      classify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 2,
          info: { name: "peer", version: "1.0.0" },
          capabilities: { session: { prompt: { image: true } } },
        },
      }),
    ).toEqual({ kind: "refused", reason: "schema-mismatch" })

    expect(
      classify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 2,
          info: { name: "peer", version: "1.0.0" },
          capabilities: { session: { mcp: { http: true } } },
        },
      }),
    ).toEqual({ kind: "refused", reason: "schema-mismatch" })
  })

  test("rejects a v2 response that omits required info", () => {
    expect(classify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 2 } })).toEqual({
      kind: "refused",
      reason: "schema-mismatch",
    })
  })

  test("accepts a strict v1 response as a downgrade", () => {
    expect(
      classify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          agentInfo: { name: "v1-peer", version: "1.0.0" },
        },
      }),
    ).toEqual({
      kind: "v1-downgrade",
      evidence: {
        kind: "v1-initialize-response",
        response: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            prompt: { image: true, audio: null, embeddedContext: null },
            mcp: null,
          },
          agentInfo: { name: "v1-peer", version: "1.0.0" },
          authMethods: [],
        },
      },
    })
  })

  test("accepts -32022 that supports version 1 and excludes version 2", () => {
    expect(
      classify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32022, message: "Unsupported protocol version", data: { requested: 2, supported: [1] } },
      }),
    ).toEqual({
      kind: "v1-downgrade",
      evidence: { kind: "unsupported-protocol-version", supported: [1] },
    })
  })

  test("accepts -32600 whose data received protocol version 1", () => {
    expect(
      classify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32600, message: "Invalid request", data: { receivedProtocolVersion: 1 } },
      }),
    ).toEqual({
      kind: "v1-downgrade",
      evidence: { kind: "invalid-initialize-request", receivedProtocolVersion: 1 },
    })
  })

  test("refuses malformed, unsupported, auth, and non-version errors", () => {
    const cases: readonly { readonly frame: unknown; readonly reason: InitializeRefusalReason }[] = [
      { frame: "not-a-frame", reason: "malformed-frame" },
      { frame: [], reason: "malformed-frame" },
      { frame: { jsonrpc: "2.0", id: 1 }, reason: "malformed-frame" },
      {
        frame: { id: 1, result: { protocolVersion: 2, info: { name: "peer", version: "1.0.0" } } },
        reason: "malformed-frame",
      },
      {
        frame: { jsonrpc: "2.0", result: { protocolVersion: 2, info: { name: "peer", version: "1.0.0" } } },
        reason: "malformed-frame",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, result: {}, error: { code: -32600 } },
        reason: "malformed-frame",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported", data: { supported: [1, 2] } } },
        reason: "unsupported-protocol-version",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported", data: { supported: [] } } },
        reason: "unsupported-protocol-version",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported", data: { supported: ["1"] } } },
        reason: "unsupported-protocol-version",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Invalid request", data: { receivedProtocolVersion: 2 } } },
        reason: "invalid-initialize-request",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Invalid request" } },
        reason: "invalid-initialize-request",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32022, data: { supported: [1] } } },
        reason: "malformed-frame",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32600, data: { receivedProtocolVersion: 1 } } },
        reason: "malformed-frame",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: 42 } },
        reason: "malformed-frame",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { message: "Missing code" } },
        reason: "malformed-frame",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Authentication required" } },
        reason: "auth-required",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } },
        reason: "json-rpc-error",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 3 } },
        reason: "unsupported-protocol-version",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2" } },
        reason: "schema-mismatch",
      },
      {
        frame: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 2, info: { name: "peer" } } },
        reason: "schema-mismatch",
      },
      {
        frame: {
          jsonrpc: "2.0",
          id: 1,
          result: { protocolVersion: 1, agentCapabilities: [] },
        },
        reason: "schema-mismatch",
      },
    ]

    for (const { frame, reason } of cases) expect(classify(frame)).toEqual({ kind: "refused", reason })
  })

  test("refuses an exchange whose request is not the v2 first attempt", () => {
    expect(
      classifyInitializeExchange({
        request: { protocolVersion: 1 },
        observation: { kind: "frame", value: validV2Frame },
      }),
    ).toEqual({ kind: "refused", reason: "request-version-mismatch" })

    expect(
      classifyInitializeExchange({ request: undefined, observation: { kind: "frame", value: validV2Frame } }),
    ).toEqual({ kind: "refused", reason: "request-version-mismatch" })
  })

  test("maps every transport fault to a refusal", () => {
    const faults: readonly (readonly [InitializeTransportFault, InitializeRefusalReason])[] = [
      ["timeout", "transport-timeout"],
      ["eof", "transport-eof"],
      ["closed", "transport-closed"],
      ["decode", "transport-decode"],
      ["framing", "transport-framing"],
    ]

    for (const [fault, reason] of faults) expect(classifyFault(fault)).toEqual({ kind: "refused", reason })
  })
})

describe("fresh v1 handshake classification", () => {
  const v1Request = v1InitializeRequest(client, { fs: { readTextFile: true }, terminal: true })
  const classifyV1 = (value: unknown) => classifyV1InitializeExchange({ request: v1Request, observation: { kind: "frame", value } })

  test("accepts only a strict v1 initialize response for the fresh v1 request", () => {
    expect(
      classifyV1({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: 1, agentInfo: { name: "v1-peer", version: "1.0.0" } },
      }),
    ).toEqual({
      kind: "accepted",
      response: {
        protocolVersion: 1,
        agentCapabilities: null,
        agentInfo: { name: "v1-peer", version: "1.0.0" },
        authMethods: [],
      },
    })
  })

  test("refuses a version error, an unusable response, or a v2 answer on the v1 handshake", () => {
    expect(
      classifyV1({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32022, message: "Unsupported", data: { supported: [1] } },
      }),
    ).toEqual({ kind: "refused", reason: "unsupported-protocol-version" })
    expect(classifyV1({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: [] } })).toEqual({
      kind: "refused",
      reason: "schema-mismatch",
    })
    expect(
      classifyV1({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 2, info: { name: "peer", version: "1.0.0" } } }),
    ).toEqual({ kind: "refused", reason: "schema-mismatch" })
    expect(classifyV1({ jsonrpc: "2.0", id: 1, error: { code: -32022, data: { supported: [1] } } })).toEqual({
      kind: "refused",
      reason: "malformed-frame",
    })
  })

  test("refuses a v1 handshake observation that is not a v1 request or is a transport fault", () => {
    expect(
      classifyV1InitializeExchange({
        request: v2InitializeRequest(client),
        observation: { kind: "frame", value: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } } },
      }),
    ).toEqual({ kind: "refused", reason: "request-version-mismatch" })
    expect(
      classifyV1InitializeExchange({ request: v1Request, observation: { kind: "transport-fault", fault: "timeout" } }),
    ).toEqual({ kind: "refused", reason: "transport-timeout" })
    expect(
      classifyV1InitializeExchange({ request: v1Request, observation: { kind: "transport-fault", fault: "framing" } }),
    ).toEqual({ kind: "refused", reason: "transport-framing" })
  })
})

describe("initialize negotiation selection", () => {
  const response: CanonicalInitializeResponse = {
    protocolVersion: 2,
    info: { name: "peer", version: "1.0.0" },
    capabilities: null,
    authMethods: [],
  }
  const evidence: V1DowngradeEvidence = { kind: "unsupported-protocol-version", supported: [1] }

  test("keeps the v2 connection only for a strict v2 verdict", () => {
    expect(selectConnection({ kind: "v2", response }, { client })).toEqual({
      kind: "use-connection",
      protocolVersion: CANONICAL_PROTOCOL_VERSION,
      response,
    })
  })

  test("opens a fresh connection with a full v1 handshake for a supported downgrade", () => {
    expect(
      selectConnection(
        { kind: "v1-downgrade", evidence },
        { client, v1Capabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } },
      ),
    ).toEqual({
      kind: "open-fresh-connection",
      protocolVersion: V1_PROTOCOL_VERSION,
      evidence,
      request: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: "hmoc-steward", version: "0.7.0" },
      },
    })
  })

  test("never opens a second connection for a refusal", () => {
    const reasons: readonly InitializeRefusalReason[] = [
      "schema-mismatch",
      "auth-required",
      "invalid-initialize-request",
      "json-rpc-error",
      "transport-timeout",
    ]

    for (const reason of reasons) {
      expect(selectConnection({ kind: "refused", reason }, { client })).toEqual({ kind: "refuse", reason })
    }
  })
})

describe("initialize request builders", () => {
  test("builds the v2 first attempt from the canonical contract", () => {
    expect(v2InitializeRequest(client)).toEqual({
      protocolVersion: CANONICAL_PROTOCOL_VERSION,
      info: { name: "hmoc-steward", version: "0.7.0" },
    })
  })

  test("builds a full v1 initialize request with v1 client capabilities", () => {
    expect(v1InitializeRequest(client)).toEqual({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "hmoc-steward", version: "0.7.0" },
    })

    expect(v1InitializeRequest(client, { fs: { readTextFile: true }, terminal: false })).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true }, terminal: false },
      clientInfo: { name: "hmoc-steward", version: "0.7.0" },
    })
  })
})
