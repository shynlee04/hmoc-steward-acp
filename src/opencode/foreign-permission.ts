import { decideForeignPermission, decideProtectedAnchor, foreignPermissionFloor } from "../core/permission-policy"
import { ALL_PROTECTED_ANCHORS } from "../harnesses/registry"
import type {
  ForeignPermissionDecision,
  ForeignPermissionFloor,
  ForeignPermissionReason,
  NativePermissionRule,
} from "../core/permission-policy"
import { isWindowsPlatform, realPathOf, workspaceIdentity } from "../cross-os-platform"

// MH-45 (REQ-HARN-29): the foreign-ask verification token. Every brokered
// gate POST carries one minted id on the create metadata; the evaluate hook
// only answers an evaluation whose token is still registered AND whose
// (sessionID, action, resources) tuple equals the staged facts — a caller
// cannot forge consent by attaching an opaque key it never owned.
export const FOREIGN_ASK_TOKEN_META = "hivemind.askToken"

// The operation a staged gate verifies for the floor's pairing rules: a
// `read` op pairs the boundary glob under the global-read allowance, a
// `write` op pairs project-subtree edits, `other` never pairs so shell or
// unknown actions always reach a host card.
export type ForeignPermissionOp = "read" | "write" | "other"

export interface ForeignAskStage {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly anchorPaths?: readonly string[]
  readonly op: ForeignPermissionOp
  // The effective host ruleset read for THIS ask (agent rules merged with the
  // session row, host order), reevaluated only when the host leaves an ask.
  readonly rules: readonly NativePermissionRule[]
  // The legacy delegate-approval fallback the driver staged for a residual
  // ask — never applied to a floor verdict and never to a configured deny.
  readonly policy?: "deny" | "allow"
  // Staged for `ask-unsaveable` calls: downgrades a host `allow` to `ask`
  // without ever upgrading a configured `deny`.
  readonly forceAsk?: boolean
  // Staged on Mode-B parent-card fallback: host pre-evaluation ran on the
  // parent presentation session, so staged narrowed child rules govern even
  // when `evaluation.effect === "allow"` (child deny -> deny; child ask -> ask).
  readonly enforceStagedScope?: boolean
}

// ND-53 next evidence: the hook-entry witness lives on the ask's own staged
// record — `evaluate` sets it when the token's registry get hits, before
// tuple validation (entry is the witnessed fact, never a floor verdict or a
// minted card), and `unstage` deletes the record so no ghost witness
// outlives the ask. No second map and no bound: the lifetime is the ask's
// own. Mediator-internal — a caller never stages it pre-set.
interface WitnessedForeignAsk extends ForeignAskStage {
  witnessed?: boolean
}

// The mutable evaluation event the host's `permission.evaluate` hook hands
// every registered callback — a structural supertype of the installed
// `PermissionEvaluation` so the hook binds without a cast.
export interface ForeignPermissionEvaluation {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
  readonly source?: unknown
  effect: string
  message?: string
}

export interface ForeignPermissionMediator {
  readonly stage: (input: ForeignAskStage) => string
  readonly unstage: (token: string) => void
  readonly evaluate: (evaluation: ForeignPermissionEvaluation) => void
  // ND-53 next evidence: whether `evaluate` reached this token's staged
  // record — hook entry witnessed, never a claim a verdict was reached or
  // a card minted. An unknown, unstaged or never-evaluated token reads
  // false and can never borrow another ask's witness.
  readonly evaluateWitnessed: (token: string) => boolean
  readonly clear: () => void
  readonly size: () => number
}

// The action a staged gate's floor evaluates under: `external_directory`
// boundary globs take the paired op's semantic action so a verified read
// floors them under global-read while a write or unknown op keeps the card.
const gateFloorAction = (action: string, op: ForeignPermissionOp): string =>
  action === "external_directory" ? (op === "read" ? "read" : "edit") : action

const floorAllowsOp = (op: ForeignPermissionOp, reason: ForeignPermissionReason): boolean =>
  (reason === "project-subtree" && op === "write") || (reason === "global-read" && op === "read")

export const decideStagedScope = (input: {
  readonly rules: readonly NativePermissionRule[]
  readonly floor: ForeignPermissionFloor
  readonly action: string
  readonly op: ForeignPermissionOp
  readonly resources: readonly string[]
  readonly anchorPaths?: readonly string[]
}): ForeignPermissionDecision => {
  const floorAction = gateFloorAction(input.action, input.op)
  const floorDecision = decideForeignPermission({
    rules: input.rules,
    floor: input.floor,
    action: floorAction,
    resources: input.resources,
    ...(input.anchorPaths === undefined ? {} : { anchorPaths: input.anchorPaths }),
  })
  if (input.action === floorAction) return floorDecision
  const directDecision = decideForeignPermission({
    rules: input.rules,
    floor: input.floor,
    action: input.action,
    resources: input.resources,
  })
  if (directDecision.effect === "deny") return directDecision
  const anchor = decideProtectedAnchor({
    rules: input.rules,
    floor: input.floor,
    action: floorAction,
    resources: input.resources,
    ...(input.anchorPaths === undefined ? {} : { anchorPaths: input.anchorPaths }),
  })
  if (anchor?.effect === "deny") return anchor
  if (floorDecision.effect === "deny" && input.op !== "other") return floorDecision
  if (directDecision.effect === "ask") {
    return directDecision.reason === "no-permission-rule" &&
      floorDecision.effect === "allow" &&
      floorAllowsOp(input.op, floorDecision.reason)
      ? floorDecision
      : directDecision
  }
  return anchor ?? directDecision
}

// CS-DBG-01: the hook advertises the fact that produced the deny. A staged
// host rule can now decide it, so only the floor's own anchor keeps the
// protected-anchor wording.
const denyMessage = (entry: ForeignAskStage, reason: ForeignPermissionReason): string => {
  if (reason === "protected-anchor") {
    return `the project floor never authorizes ${entry.action} on ${entry.resources.join(", ")} (protected anchor)`
  }
  return reason === "host-deny"
    ? `the host permission rules deny ${entry.action} on ${entry.resources.join(", ")} (host rule)`
    : `the foreign ask for ${entry.action} on ${entry.resources.join(", ")} was denied (${reason})`
}

declare global {
  var __hmocStewardForeignAskRegistriesV1: Map<string, Map<string, ForeignAskStage>> | undefined
}

const sharedRegistriesByCwd = (globalThis.__hmocStewardForeignAskRegistriesV1 ??= new Map())

// Process-scoped per-cwd registry so staged tokens survive plugin reloads.
export const foreignAskRegistryFor = (cwd: string): Map<string, ForeignAskStage> => {
  let canonical = cwd
  try {
    canonical = realPathOf(cwd)
  } catch {
    // A workspace that is not on disk yet still has a lexical identity.
  }
  const identity = workspaceIdentity(canonical)
  const key = isWindowsPlatform() ? identity.toLowerCase() : identity
  let registry = sharedRegistriesByCwd.get(key)
  if (registry === undefined) {
    registry = new Map<string, ForeignAskStage>()
    sharedRegistriesByCwd.set(key, registry)
  }
  return registry
}

export const createForeignPermissionMediator = (input: {
  readonly cwd: string
  readonly platform?: string
  // The registry is process state, not generation state: a driver pinned by
  // a binding that survives a plugin reload still stages through its own
  // generation's bridge while only the newest generation's evaluate hook is
  // live. Sharing one map keeps those tokens answerable; the tuple check
  // still confines each token to the single evaluation it was minted for.
  readonly registry?: Map<string, ForeignAskStage>
}): ForeignPermissionMediator => {
  const floor = foreignPermissionFloor(input.cwd, input.platform, ALL_PROTECTED_ANCHORS)
  const registry = input.registry ?? new Map<string, ForeignAskStage>()

  const evaluate = (evaluation: ForeignPermissionEvaluation): void => {
    const token = evaluation.metadata?.[FOREIGN_ASK_TOKEN_META]
    const entry = typeof token === "string" ? registry.get(token) : undefined
    // The registry hit itself is the witnessed fact — recorded before the
    // effect guard and the tuple check so a host-decided or mismatched
    // evaluation still proves the hook entered.
    if (entry !== undefined) Reflect.set(entry, "witnessed", true)
    if (entry === undefined) return
    if (
      entry.sessionID !== evaluation.sessionID ||
      entry.action !== evaluation.action ||
      entry.resources.length !== evaluation.resources.length ||
      !entry.resources.every((resource, index) => resource === evaluation.resources[index])
    ) return
    if (evaluation.effect === "allow") {
      const override = entry.enforceStagedScope === true
        ? decideStagedScope({
            rules: entry.rules,
            floor,
            action: entry.action,
            op: entry.op,
            resources: entry.resources,
            ...(entry.anchorPaths === undefined ? {} : { anchorPaths: entry.anchorPaths }),
          })
        : decideProtectedAnchor({
            rules: entry.rules,
            floor,
            action: gateFloorAction(entry.action, entry.op),
            resources: entry.resources,
            ...(entry.anchorPaths === undefined ? {} : { anchorPaths: entry.anchorPaths }),
          })
      if (override?.effect === "deny") {
        evaluation.effect = "deny"
        evaluation.message = denyMessage(entry, override.reason)
        return
      }
      if (override?.effect === "ask") {
        evaluation.effect = "ask"
        return
      }
      if (entry.forceAsk === true) {
        evaluation.effect = "ask"
      }
      return
    }
    if (evaluation.effect !== "ask") return
    const decision = decideStagedScope({
      rules: entry.rules,
      floor,
      action: entry.action,
      op: entry.op,
      resources: entry.resources,
      ...(entry.anchorPaths === undefined ? {} : { anchorPaths: entry.anchorPaths }),
    })
    if (decision.effect === "deny") {
      evaluation.effect = "deny"
      evaluation.message = denyMessage(entry, decision.reason)
      return
    }
    if (decision.reason === "protected-anchor" || entry.forceAsk === true) return
    if (decision.effect === "allow" && floorAllowsOp(entry.op, decision.reason)) {
      evaluation.effect = "allow"
      return
    }
    if (entry.policy === "deny") {
      evaluation.effect = "deny"
      evaluation.message = "the delegate approval policy is deny — the gate the host left open was refused"
      return
    }
    if (entry.policy === "allow") evaluation.effect = "allow"
  }

  return {
    stage: (staged) => {
      const token = `hmtk_${crypto.randomUUID()}`
      const record: WitnessedForeignAsk = { ...staged, witnessed: false }
      registry.set(token, record)
      return token
    },
    unstage: (token) => {
      registry.delete(token)
    },
    evaluate,
    evaluateWitnessed: (token) => {
      const entry = registry.get(token)
      return entry !== undefined && Reflect.get(entry, "witnessed") === true
    },
    clear: () => {
      registry.clear()
    },
    size: () => registry.size,
  }
}
