import {
  INTERACTIVE_ASK_CLASSES,
  PROTECTED_PERMISSION_ANCHORS,
  extractShellPathTokens,
  foreignToolKindHostAction,
  stripStockDefaultHostEnvRules,
} from "./permission-anchors"

export {
  INTERACTIVE_ASK_CLASSES,
  NATIVE_NON_SPLIT_KINDS,
  PROTECTED_PERMISSION_ANCHORS,
  STOCK_DEFAULT_HOST_ENV_TRIPLET,
  extractShellPathTokens,
  foreignToolKindHostAction,
  isStockDefaultHostEnvRule,
  stripStockDefaultHostEnvRules,
} from "./permission-anchors"
export type { StockEnvTripletRule, StockPermissionRuleLike } from "./permission-anchors"

export interface HarnessPermissionsFacetConfig {
  readonly id: string
  readonly askingValue: string
}

export type HarnessAskingPosture =
  | {
    readonly kind: "mode"
    readonly askingModes: readonly string[]
    readonly coveredAskClasses: readonly string[]
    readonly requiresLiveModeVerification: boolean
  }
  | {
    readonly kind: "default-interactive"
    readonly coveredAskClasses: readonly string[]
  }
  | {
    readonly kind: "permissions-facet"
    readonly facet: HarnessPermissionsFacetConfig
    readonly coveredAskClasses: readonly string[]
  }

export interface HarnessPermissionMetadata {
  readonly harnessId: string
  readonly delegatedModes: readonly string[]
  readonly planModes: readonly string[]
  readonly askingModes: readonly string[]
  readonly readOnlyQaModes: readonly string[]
  readonly autoApprovingModes: readonly string[]
  readonly permissionsFacet?: HarnessPermissionsFacetConfig
  readonly askingPosture: HarnessAskingPosture
}

const ACP_MODE_URI_PREFIX = "https://agentclientprotocol.com/protocol/session-modes#"

export const HARNESS_PERMISSION_METADATA: Readonly<Record<string, HarnessPermissionMetadata>> = Object.freeze({
  devin: Object.freeze({
    harnessId: "devin",
    delegatedModes: Object.freeze(["accept-edits", "smart", "bypass"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze(["normal"]),
    readOnlyQaModes: Object.freeze(["ask"]),
    autoApprovingModes: Object.freeze(["accept-edits", "smart", "bypass", "autonomous"]),
    askingPosture: Object.freeze({
      kind: "mode",
      askingModes: Object.freeze(["normal"]),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
      requiresLiveModeVerification: true,
    }),
  }),
  antigravity: Object.freeze({
    harnessId: "antigravity",
    delegatedModes: Object.freeze(["default"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze(["default"]),
    readOnlyQaModes: Object.freeze([]),
    autoApprovingModes: Object.freeze(["yolo", "auto", "auto_edit", "accept-edits"]),
    askingPosture: Object.freeze({
      kind: "mode",
      askingModes: Object.freeze(["default"]),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
      requiresLiveModeVerification: false,
    }),
  }),
  "claude-acp": Object.freeze({
    harnessId: "claude-acp",
    // Default first: candidates precede the primary in modeCandidateList,
    // so "auto" here would win over the profile's declared default mode.
    delegatedModes: Object.freeze(["default", "auto"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze(["default"]),
    readOnlyQaModes: Object.freeze([]),
    autoApprovingModes: Object.freeze(["auto", "acceptEdits", "accept-edits", "bypassPermissions", "dontAsk"]),
    askingPosture: Object.freeze({
      kind: "mode",
      askingModes: Object.freeze(["default"]),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
      requiresLiveModeVerification: false,
    }),
  }),
  cursor: Object.freeze({
    harnessId: "cursor",
    delegatedModes: Object.freeze(["agent", "default"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze([]),
    readOnlyQaModes: Object.freeze(["ask"]),
    autoApprovingModes: Object.freeze(["auto", "accept-edits", "yolo", "bypass"]),
    askingPosture: Object.freeze({
      kind: "default-interactive",
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    }),
  }),
  "github-copilot": Object.freeze({
    harnessId: "github-copilot",
    delegatedModes: Object.freeze([`${ACP_MODE_URI_PREFIX}agent`, "agent", "default"]),
    planModes: Object.freeze([`${ACP_MODE_URI_PREFIX}plan`, "plan"]),
    askingModes: Object.freeze([]),
    readOnlyQaModes: Object.freeze([]),
    autoApprovingModes: Object.freeze([`${ACP_MODE_URI_PREFIX}autopilot`, "autopilot", "auto", "on"]),
    permissionsFacet: Object.freeze({ id: "allow_all", askingValue: "off" }),
    askingPosture: Object.freeze({
      kind: "permissions-facet",
      facet: Object.freeze({ id: "allow_all", askingValue: "off" }),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    }),
  }),
})

export const harnessPermissionMetadataFor = (harnessId: string): HarnessPermissionMetadata | undefined =>
  Object.hasOwn(HARNESS_PERMISSION_METADATA, harnessId) ? HARNESS_PERMISSION_METADATA[harnessId] : undefined

// The profile mode-list spread, owned beside the metadata it derives from
// so every profile (including Antigravity's, which cannot import the
// profile module without a cycle) declares identical lists.
export const permissionModesFor = (id: string) => {
  const meta = HARNESS_PERMISSION_METADATA[id]
  return meta === undefined
    ? {}
    : {
      delegatedModes: meta.delegatedModes,
      planModes: meta.planModes,
      ...(meta.askingModes.length > 0 ? { askingModes: meta.askingModes } : {}),
      ...(meta.permissionsFacet === undefined ? {} : { permissionsFacet: meta.permissionsFacet }),
    }
}

// Slug comparison is anchored to the official ACP mode-URI prefix (see
// modesMatch in ./mode-policy): a foreign URI that merely ends in `#agent`
// must never satisfy an official `#agent` candidate.
const modeSlug = (mode: string): string => {
  const trimmed = mode.trim()
  return (trimmed.startsWith(ACP_MODE_URI_PREFIX) ? trimmed.slice(ACP_MODE_URI_PREFIX.length) : trimmed).toLowerCase()
}

const modeIdMatchesCandidate = (actual: string, candidate: string): boolean => {
  const a = actual.trim()
  const c = candidate.trim()
  if (a === "" || c === "") return false
  if (a === c) return true
  if (a.startsWith(ACP_MODE_URI_PREFIX) || c.startsWith(ACP_MODE_URI_PREFIX)) {
    return modeSlug(a) === modeSlug(c)
  }
  return false
}

const GLOBAL_REJECTED_ASKING_SLUGS: ReadonlySet<string> = new Set([
  "ask",
  "accept-edits",
  "acceptedits",
  "auto",
  "auto_edit",
  "yolo",
  "bypass",
  "bypasspermissions",
  "autonomous",
  "autopilot",
  "smart",
  "dontask",
])

// Rejection is defense-in-depth and deliberately broader than acceptance
// matching: any URI whose last `#` segment names a rejected mode counts,
// even from a foreign scheme. Acceptance (modeIdMatchesCandidate) stays
// anchored to the official ACP prefix.
const rejectionSlug = (mode: string): string => {
  const trimmed = mode.trim()
  const hash = trimmed.lastIndexOf("#")
  return (hash === -1 ? trimmed : trimmed.slice(hash + 1)).toLowerCase()
}

export const isRejectedAskingMode = (mode: string, harnessId?: string): boolean => {
  const trimmed = mode.trim()
  if (trimmed === "") return true
  const slug = rejectionSlug(trimmed)
  if (GLOBAL_REJECTED_ASKING_SLUGS.has(slug)) return true
  const meta = harnessId === undefined ? undefined : harnessPermissionMetadataFor(harnessId)
  if (meta === undefined) return false
  return (
    meta.readOnlyQaModes.some((candidate) => modeIdMatchesCandidate(trimmed, candidate) || rejectionSlug(candidate) === slug) ||
    meta.autoApprovingModes.some((candidate) => modeIdMatchesCandidate(trimmed, candidate) || rejectionSlug(candidate) === slug)
  )
}

export type AskingCoverageSupportVerdict =
  | {
    readonly kind: "supported"
    readonly channelId: "asking-mode" | "permissions-facet-asking"
    readonly coveredActions: readonly string[]
    readonly evidence: string
  }
  | {
    readonly kind: "unsupported"
    readonly reason:
      | "permission-mediation-unavailable"
      | "mode-not-asking"
      | "asking-mode-unadvertised"
      | "permissions-facet-not-asking"
    readonly detail: string
  }

export const evaluateAskingCoverageSupport = (input: {
  readonly harness: string
  readonly mode?: string
  readonly permissionMediationAvailable: boolean
  readonly availableModeIds?: readonly string[]
  readonly permissionsFacetValue?: string
}): AskingCoverageSupportVerdict => {
  if (!input.permissionMediationAvailable) {
    return {
      kind: "unsupported",
      reason: "permission-mediation-unavailable",
      detail: `${input.harness} asking mediation requires a wired host permission bridge`,
    }
  }
  if (input.mode !== undefined && isRejectedAskingMode(input.mode, input.harness)) {
    return {
      kind: "unsupported",
      reason: "mode-not-asking",
      detail: `${input.harness} mode "${input.mode}" is auto-approving or read-only Q&A, never asking coverage`,
    }
  }
  const meta = harnessPermissionMetadataFor(input.harness)
  if (meta === undefined) {
    if (input.mode === undefined) {
      return {
        kind: "unsupported",
        reason: "mode-not-asking",
        detail: `${input.harness} did not declare an asking mode`,
      }
    }
    if (
      input.availableModeIds !== undefined &&
      !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
    ) {
      return {
        kind: "unsupported",
        reason: "asking-mode-unadvertised",
        detail: `${input.harness} live availableModes [${input.availableModeIds.join(", ") || "none"}] omits "${input.mode}"`,
      }
    }
    return {
      kind: "supported",
      channelId: "asking-mode",
      coveredActions: INTERACTIVE_ASK_CLASSES,
      evidence: `${input.harness} asserted asking mode "${input.mode}" with host session/request_permission mediation`,
    }
  }
  switch (meta.askingPosture.kind) {
    case "permissions-facet": {
      const { facet, coveredAskClasses } = meta.askingPosture
      if (input.permissionsFacetValue !== facet.askingValue) {
        return {
          kind: "unsupported",
          reason: "permissions-facet-not-asking",
          detail: `${input.harness} requires ${facet.id}="${facet.askingValue}" for asking coverage (observed "${input.permissionsFacetValue ?? "unset"}")`,
        }
      }
      return {
        kind: "supported",
        channelId: "permissions-facet-asking",
        coveredActions: coveredAskClasses,
        evidence: `${input.harness} asserted ${facet.id}="${facet.askingValue}" with host session/request_permission mediation`,
      }
    }
    case "default-interactive": {
      if (
        input.mode !== undefined &&
        input.availableModeIds !== undefined &&
        !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
      ) {
        return {
          kind: "unsupported",
          reason: "asking-mode-unadvertised",
          detail: `${input.harness} live availableModes [${input.availableModeIds.join(", ") || "none"}] omits "${input.mode}"`,
        }
      }
      return {
        kind: "supported",
        channelId: "asking-mode",
        coveredActions: meta.askingPosture.coveredAskClasses,
        evidence: `${input.harness} default interactive asking posture with host session/request_permission mediation`,
      }
    }
    case "mode": {
      const { askingModes, coveredAskClasses, requiresLiveModeVerification } = meta.askingPosture
      if (input.mode === undefined || !askingModes.some((m) => modeIdMatchesCandidate(input.mode!, m))) {
        return {
          kind: "unsupported",
          reason: "mode-not-asking",
          detail: `${input.harness} mode "${input.mode ?? "(none)"}" is not in declared askingModes [${askingModes.join(", ")}]`,
        }
      }
      if (requiresLiveModeVerification) {
        if (
          input.availableModeIds === undefined ||
          !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
        ) {
          return {
            kind: "unsupported",
            reason: "asking-mode-unadvertised",
            detail: `${input.harness} asking mode "${input.mode}" is not live-advertised in availableModes [${input.availableModeIds?.join(", ") ?? "unverified"}]`,
          }
        }
      } else if (
        input.availableModeIds !== undefined &&
        !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
      ) {
        return {
          kind: "unsupported",
          reason: "asking-mode-unadvertised",
          detail: `${input.harness} live availableModes [${input.availableModeIds.join(", ") || "none"}] omits "${input.mode}"`,
        }
      }
      return {
        kind: "supported",
        channelId: "asking-mode",
        coveredActions: coveredAskClasses,
        evidence: `${input.harness} verified asking mode "${input.mode}" with host session/request_permission mediation`,
      }
    }
  }
}
