import { fileURLToPath } from "node:url"
import { Acp } from "../../src/acp"
import type { AcpClientCapabilities, AcpEvents, UpdateMeta } from "../../src/acp"
import { readArtifactIdentity, realPathOf } from "../../src/cross-os-platform"
import {
  antigravityDialect,
  claudeAcpDialect,
  copilotDialect,
  cursorDialect,
  devinDialect,
  type WireDialect,
} from "../../src/wire-dialect"
import { freebuffFixtureDialect } from "./profile"

export const FAKE_BIN = fileURLToPath(new URL("../fake-acp.ts", import.meta.url))

export type FakeDialect = "devin" | "antigravity" | "claude-acp" | "cursor" | "github-copilot" | "freebuff"
// Legacy loop set: long-standing suites assert devin/antigravity/freebuff
// wire shapes specifically. New dialects are opted into explicitly.
export const FAKE_DIALECTS: readonly FakeDialect[] = ["devin", "antigravity", "freebuff"]

export const wireDialectFor = (dialect: FakeDialect): WireDialect =>
  dialect === "antigravity"
    ? antigravityDialect
    : dialect === "claude-acp"
      ? claudeAcpDialect
      : dialect === "cursor"
        ? cursorDialect
        : dialect === "github-copilot"
          ? copilotDialect
          : dialect === "freebuff"
            ? freebuffFixtureDialect
            : devinDialect

// The meta the real client would deliver for `update` under `dialect` —
// in-process stub engines emit updates through the same typed seam rather
// than repeating vendor key knowledge.
export const stubMeta = (dialect: FakeDialect, update: unknown): UpdateMeta =>
  wireDialectFor(dialect).updateMeta?.(update) ?? {}

export interface FakeEngineOptions {
  readonly scenario?: string
  readonly env?: Record<string, string>
  readonly requestTimeoutMs?: number
  readonly dialect?: FakeDialect
  // The launch contract's declared ACP version — mirrors
  // `view.launch.acpVersion` in the real spawnProfileEngine stamp (the
  // Devin contract declares none; Antigravity pins "1.4.0").
  readonly acpVersion?: string
}

export const fakeEngineSpawn =
  (options: FakeEngineOptions = {}) =>
    (input: { cwd: string; events: AcpEvents; clientCapabilities?: AcpClientCapabilities }) => {
      // The same provenance the real spawnProfileEngine stamps (MH-28 S-2):
      // canonical binary path, the launch contract's declared version, and
      // the artifact's measured identity — evidence rows scope-match
      // exactly what the lane's acpBinary provenance reports.
      const launched = realPathOf(FAKE_BIN)
      return Acp.spawn({
        argv: [process.execPath, FAKE_BIN, "acp"],
        cwd: input.cwd,
        autoApprove: false,
        requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
        dialect: wireDialectFor(options.dialect ?? "devin"),
        env: {
          FAKE_ACP_SCENARIO: options.scenario ?? "basic",
          FAKE_ACP_DIALECT: options.dialect ?? "devin",
          FAKE_ACP_LOG: options.env?.FAKE_ACP_LOG ?? "",
          ...(options.env ?? {}),
        },
        events: input.events,
        ...(input.clientCapabilities === undefined ? {} : { clientCapabilities: input.clientCapabilities }),
        acpBinaryProvenance: {
          path: launched,
          version: options.acpVersion ?? null,
          identity: readArtifactIdentity(launched),
        },
      })
    }
