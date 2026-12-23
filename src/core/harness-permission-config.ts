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

export interface HarnessReadOnlyQaConfig {
  readonly modes: readonly string[]
  readonly coveredDenyClasses: readonly string[]
  readonly requiresLiveModeVerification: true
}

export type HarnessAskingPosture =
  | {
    readonly kind: "mode"
    readonly askingMode?: string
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
  | {
    readonly kind: "none"
    readonly reason: "devin-acp-lacks-edit-asking-mode" | "edit-ask-without-asking-mode"
    readonly readOnlyQa?: HarnessReadOnlyQaConfig
  }

export interface HarnessPermissionMetadata {
  readonly harnessId: string
  readonly delegatedMode: string
  readonly delegatedModes: readonly string[]
  readonly planMode?: string
  readonly planModes: readonly string[]
  readonly readOnlyQaModes: readonly string[]
  readonly autoApprovingModes: readonly string[]
  readonly askingPosture: HarnessAskingPosture
}

export const ACP_SESSION_MODE_URI_PREFIX = "https://agentclientprotocol.com/protocol/session-modes#"

// Derive profile mode fields directly from the adapter-owned metadata row so
// every profile declares its permission contract once.
export const permissionModesFor = (meta: HarnessPermissionMetadata) => {
  const modePosture = meta.askingPosture.kind === "mode" ? meta.askingPosture : undefined
  const askingMode = modePosture === undefined ? undefined : (modePosture.askingMode ?? modePosture.askingModes[0])
  return {
    permissionMetadata: meta,
    delegatedMode: meta.delegatedMode,
    delegatedModes: meta.delegatedModes,
    ...(meta.planMode === undefined ? {} : { planMode: meta.planMode }),
    planModes: meta.planModes,
    ...(askingMode === undefined ? {} : { askingMode }),
    ...(modePosture === undefined || modePosture.askingModes.length === 0 ? {} : { askingModes: modePosture.askingModes }),
    ...(meta.askingPosture.kind !== "permissions-facet" ? {} : { permissionsFacet: meta.askingPosture.facet }),
  }
}

// Slug comparison is anchored to the official ACP mode-URI prefix: a foreign
// URI that merely ends in `#agent` must never satisfy an official `#agent`
// candidate.
const modeSlug = (mode: string): string => {
  const trimmed = mode.trim()
  return (trimmed.startsWith(ACP_SESSION_MODE_URI_PREFIX) ? trimmed.slice(ACP_SESSION_MODE_URI_PREFIX.length) : trimmed).toLowerCase()
}

export const modesMatch = (a: string, b: string): boolean => {
  const left = a.trim()
  const right = b.trim()
  if (left === "" || right === "") return false
  if (left === right) return true
  if (left.startsWith(ACP_SESSION_MODE_URI_PREFIX) || right.startsWith(ACP_SESSION_MODE_URI_PREFIX)) {
    return modeSlug(left) === modeSlug(right)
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
// even from a foreign scheme. Acceptance (modesMatch) stays anchored to the
// official ACP prefix.
const rejectionSlug = (mode: string): string => {
  const trimmed = mode.trim()
  const hash = trimmed.lastIndexOf("#")
  return (hash === -1 ? trimmed : trimmed.slice(hash + 1)).toLowerCase()
}

export const isRejectedAskingMode = (mode: string, metadata?: HarnessPermissionMetadata): boolean => {
  const trimmed = mode.trim()
  if (trimmed === "") return true
  const slug = rejectionSlug(trimmed)
  if (GLOBAL_REJECTED_ASKING_SLUGS.has(slug)) return true
  if (metadata === undefined) return false
  const qaModes = [
    ...metadata.readOnlyQaModes,
    ...(metadata.askingPosture.kind === "none" ? (metadata.askingPosture.readOnlyQa?.modes ?? []) : []),
  ]
  const matchesAny = (list: readonly string[]) =>
    list.some((candidate) => modesMatch(trimmed, candidate) || rejectionSlug(candidate) === slug)
  return matchesAny(qaModes) || matchesAny(metadata.autoApprovingModes)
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
      | "devin-acp-lacks-edit-asking-mode"
      | "edit-ask-without-asking-mode"
    readonly detail: string
  }

export const evaluateAskingCoverageSupport = (input: {
  readonly harness: string
  readonly metadata: HarnessPermissionMetadata | undefined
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
  if (input.mode !== undefined && isRejectedAskingMode(input.mode, input.metadata)) {
    return {
      kind: "unsupported",
      reason: "mode-not-asking",
      detail: `${input.harness} mode "${input.mode}" is auto-approving or read-only Q&A, never asking coverage`,
    }
  }
  const meta = input.metadata
  if (meta === undefined) {
    return {
      kind: "unsupported",
      reason: "edit-ask-without-asking-mode",
      detail: `${input.harness} declares no verified permissionMetadata for asking coverage`,
    }
  }
  switch (meta.askingPosture.kind) {
    case "none": {
      return {
        kind: "unsupported",
        reason: meta.askingPosture.reason,
        detail: `${input.harness} ACP advertises no asking/mediation mode for prompted actions`,
      }
    }
    case "permissions-facet": {
      const { facet, coveredAskClasses } = meta.askingPosture
      const mode = input.mode
      if (mode !== undefined && !meta.delegatedModes.some((candidate) => modesMatch(mode, candidate))) {
        return {
          kind: "unsupported",
          reason: "mode-not-asking",
          detail: `${input.harness} mode "${mode}" does not support ${facet.id} mediation`,
        }
      }
      if (input.permissionsFacetValue !== facet.askingValue) {
        return {
          kind: "unsupported",
          reason: "permissions-facet-not-asking",
          detail: `${input.harness} requires ${facet.id}="${facet.askingValue}" for asking coverage (observed "${input.permissionsFacetValue ?? "unset"}")`,
        }
      }
      if (input.availableModeIds !== undefined &&
        !input.availableModeIds.some((id) => meta.delegatedModes.some((candidate) => modesMatch(id, candidate)))) {
        return {
          kind: "unsupported",
          reason: "asking-mode-unadvertised",
          detail: `${input.harness} live availableModes omit every declared mode for ${facet.id} mediation`,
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
        !input.availableModeIds.some((avail) => modesMatch(avail, input.mode!))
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
      if (input.mode === undefined || !askingModes.some((m) => modesMatch(input.mode!, m))) {
        return {
          kind: "unsupported",
          reason: "mode-not-asking",
          detail: `${input.harness} mode "${input.mode ?? "(none)"}" is not in declared askingModes [${askingModes.join(", ")}]`,
        }
      }
      if (requiresLiveModeVerification) {
        if (
          input.availableModeIds === undefined ||
          !input.availableModeIds.some((avail) => modesMatch(avail, input.mode!))
        ) {
          return {
            kind: "unsupported",
            reason: "asking-mode-unadvertised",
            detail: `${input.harness} asking mode "${input.mode}" is not live-advertised in availableModes [${input.availableModeIds?.join(", ") ?? "unverified"}]`,
          }
        }
      } else if (
        input.availableModeIds !== undefined &&
        !input.availableModeIds.some((avail) => modesMatch(avail, input.mode!))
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
