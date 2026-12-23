import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import { isBridgeOwnedTool } from "../bridge/request"
import { bridgeResultBlock } from "../inputs/pairing"
import { DEFAULT_FALLBACK_SEED_CHAR_BUDGET, resolveSeedCharBudget } from "../inputs/seed-budget"
import type { ConsumedStamp } from "../inputs/wire-text"
import { type readConsumedStamp, planSeed, planDelivery, readBridgeResults } from "../native-inputs"
import type { SwitchVerdict } from "../native-switch"
import type { NativeSessionParentage } from "../../core/permission-policy"
import { operatorInstructionsSection } from "../../operator-instructions"
import type { NativeCreationPolicy, SessionBinding, SessionBindingRead } from "../provider-types"
import type { TrajectorySwitchCause } from "./admission-switch"
import { switchedOutKeyFor, readSessionBindingDocument } from "./binding-format"
import { isBridgeEnabled } from "./bridge-grants"
import { bridgePendingFor } from "./bridge-turn"
import { CreationAdmissionRefusal } from "./creation-settings"
import { journal } from "./journal"
import { interruptible, stoppedError, stoppedIdle } from "./language-stream"
import { promptProjection } from "./request-markers"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"

export const latestBarrierInHistory = (history: ConsumedStamp["history"]): string | undefined => {
  if (!Array.isArray(history)) return undefined
  for (let index = history.length - 1; index >= 0; index--) {
    const row = history[index]
    if (row?.kind === "compaction") return row.id
  }
  return undefined
}

const collectSeedBridgeResults = (
  runtime: ProviderRuntime,
  input: {
    readonly key: string
    readonly bound: SessionBinding | undefined
    readonly call: LanguageModelV3CallOptions
    readonly preservedBridgeCalls?: readonly string[]
  },
) => {
  const { key, bound, call, preservedBridgeCalls } = input
  const ownedBound = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  if (!isBridgeEnabled(runtime.options.bridge) || ownedBound?.bridge?.enabled !== true) return []
  const preserved = new Set(preservedBridgeCalls ?? [])
  const ledger = bridgePendingFor(runtime, key)
  return readBridgeResults(call.prompt).filter(
    (carrier) =>
      isBridgeOwnedTool(carrier.toolName) &&
      (preserved.has(carrier.callId) || ledger.pending(carrier.callId) !== undefined),
  )
}

export const appendSeedBridgeResults = (
  runtime: ProviderRuntime,
  input: {
    readonly key: string
    readonly bound: SessionBinding | undefined
    readonly call: LanguageModelV3CallOptions
    readonly plan: Extract<ReturnType<typeof planSeed>, { kind: "deliver" }>
    readonly preservedBridgeCalls?: readonly string[]
  },
): Extract<ReturnType<typeof planSeed>, { kind: "deliver" }> => {
  const { plan } = input
  const results = collectSeedBridgeResults(runtime, input)
  if (results.length === 0) return plan
  const extraCalls = results.map((carrier) => carrier.callId)
  const mergedBridgeCalls = [...new Set([...(plan.bridgeCalls ?? []), ...extraCalls])]
  const text = [plan.text, ...results.map(bridgeResultBlock)].join("\n\n")
  const addedChars = text.length - plan.text.length
  return {
    ...plan,
    text,
    bridgeCalls: mergedBridgeCalls,
    ...(plan.seedTrimmed === undefined
      ? {}
      : { seedTrimmed: { ...plan.seedTrimmed, finalChars: text.length, maxChars: plan.seedTrimmed.maxChars + addedChars } }),
  }
}

export const planAdmissionDelivery = async (runtime: ProviderRuntime, input: {
  readonly bound: SessionBinding | undefined
  readonly switchCause: TrajectorySwitchCause | undefined
  readonly foreignResume: boolean
  readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly call: LanguageModelV3CallOptions
  readonly key: string
  readonly release: () => void
  readonly childSessionID: string
  readonly signal: AbortSignal
  readonly recoveryNote: string | undefined
  readonly switchVerdict: SwitchVerdict
  readonly wireModel: string | undefined
  readonly activeAuthAccountId?: string
}) => {
  const { bound, switchCause, foreignResume, stampRead, call, key, release, childSessionID, signal, recoveryNote, switchVerdict, wireModel } = input
  const ownedBound = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const freshTrajectory = bound === undefined || switchCause !== undefined || foreignResume
  const escapeSlashCommands = runtime.options.profile.dialect.escapeSlashCommands === true
  let plan: ReturnType<typeof planSeed>
  if (freshTrajectory) {
    const seed = planSeed({
      stamp: stampRead.stamp,
      prompt: promptProjection(call.prompt),
      priorCursor: bound?.consumedInputs ?? [],
      ...(ownedBound?.inputDispositions === undefined ? {} : { dispositions: ownedBound.inputDispositions }),
      ...(ownedBound?.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: ownedBound.replayableCancelledInputs }),
      requireHistory: bound !== undefined,
      escapeSlashCommands,
      roleDeliveredViaSessionMeta: runtime.options.profile.dialect.sessionSystemPromptMeta !== undefined,
    })
    plan = seed.kind === "deliver" ? appendSeedBridgeResults(runtime, { key, bound, call, plan: seed }) : seed
  } else {
    plan = planDelivery({
      stamp: stampRead.stamp,
      prompt: promptProjection(call.prompt),
      delivered: bound?.consumedInputs ?? [],
      ...(ownedBound?.inputDispositions === undefined ? {} : { dispositions: ownedBound.inputDispositions }),
      ...(ownedBound?.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: ownedBound.replayableCancelledInputs }),
      catchUp: ownedBound?.catchUpRows ?? [],
      ...(ownedBound?.roleDelivery === undefined ? {} : { roleDelivery: ownedBound.roleDelivery }),
      // SET-14: a bound trajectory re-delivers its frozen operator
      // section only while its own marker is unmarked — the record's
      // bytes, never a live fold.
      ...(ownedBound?.operator === undefined ? {} : { operator: ownedBound.operator }),
      ...(ownedBound?.operatorDelivery === undefined ? {} : { operatorDelivery: ownedBound.operatorDelivery }),
      escapeSlashCommands,
      // NBR-11: the next request's actual tool-result parts continue
      // only calls this binding's ledger still owns — unknown, stale,
      // duplicate or cross-binding identities deliver nothing.
      ...(isBridgeEnabled(runtime.options.bridge) && ownedBound?.bridge?.enabled === true
        ? {
            bridge: {
              results: readBridgeResults(call.prompt),
              pending: (callId: string) => runtime.bridgePendings.get(key)?.pending(callId) !== undefined,
              owned: isBridgeOwnedTool,
            },
          }
        : {}),
    })
  }
  if (plan.kind === "pause") {
    release()
    journal(runtime, { event: "paused", reason: plan.reason, session: childSessionID, ...(switchCause === undefined ? {} : { switchCause }) })
    // A foreign-harness takeover names the harness mismatch in the
    // visible pause — the trajectory was never this driver's.
    const prefix =
      switchCause === "harness" && bound !== undefined
        ? `harness takeover (${bound.harness} → ${runtime.options.profile.id}): `
        : ""
    return stoppedError(new Error(`native delegation: ${prefix}${plan.reason} — paused with no foreign effects`))
  }
  if (plan.kind === "idle") {
    release()
    return stoppedIdle(runtime, childSessionID, plan.reason)
  }
  // ND-34: the wire-actual leading system row won over the stamped
  // baseline — a post-stamp mutation (e.g. another plugin's
  // `system.unshift`) revised the epoch baseline. Delivered truthfully,
  // journaled, never silent.
  if (plan.baselineDiverged === true) {
    journal(runtime, { event: "role-baseline-diverged", session: childSessionID, stampedBaseline: stampRead.stamp.role.system })
  }
  // The switch note below claims the prior trajectory is preserved. Make
  // that true before the note or any foreign effect exists: copy the
  // exact canonical row to the switched-out keyspace now, and refuse the
  // switch by name when the copy cannot be guaranteed. This eager copy
  // also covers the later promotion write, which skips a row this driver
  // already preserved.
  if ((switchCause === "harness" || switchCause === "account-switch" || switchCause === "tainted-session") && bound !== undefined) {
    const preserveKey = switchedOutKeyFor(childSessionID, bound.harness, bound.foreignSessionID)
    let previous: SessionBindingRead
    try {
      previous = readSessionBindingDocument(await interruptible(runtime.options.storage.get(key), signal))
      if (previous.kind !== "ok") {
        throw new Error(`the replaced row is ${previous.kind}`)
      }
      // A row already preserved at this exact trajectory key is immutable
      // history — retain it verbatim rather than overwrite it.
      const existing = await interruptible(runtime.options.storage.get(preserveKey), signal)
      if (existing === undefined) await interruptible(runtime.options.storage.set(preserveKey, previous.record), signal)
    } catch (error) {
      release()
      const detail = error instanceof Error ? error.message : String(error)
      journal(runtime, {
        event: "switch", outcome: "preserve-refused", session: childSessionID,
        replacedHarness: bound.harness, harness: runtime.options.profile.id, key: preserveKey,
      })
      const switchDesc = switchCause === "account-switch"
        ? `account switch ${ownedBound?.accountId ?? "default"} -> ${input.activeAuthAccountId ?? "default"}`
        : switchCause === "tainted-session"
          ? `tainted session rotation ${bound.foreignSessionID}`
          : `harness switch ${bound.harness} -> ${runtime.options.profile.id}`
      return stoppedError(
        new Error(`native delegation: ${switchDesc} cannot preserve ${preserveKey} — refused before any foreign effects (${detail})`),
      )
    }
    runtime.preservedCanonicalSwitches.add(preserveKey)
    journal(runtime, switchCause === "tainted-session"
      ? { event: "tainted-session-rotated", session: childSessionID, foreignSession: bound.foreignSessionID, preserveKey }
      : {
          event: "switch", outcome: "preserved", session: childSessionID,
          replacedHarness: bound.harness, harness: runtime.options.profile.id, key: preserveKey,
        })
  }
  const switchNote = switchCause === "harness" && bound !== undefined
    ? `[switched] harness ${bound.harness} -> ${runtime.options.profile.id}; new trajectory started, prior trajectory preserved`
    : switchCause === "account-switch" && bound !== undefined
      ? `[switched] account ${ownedBound?.accountId ?? "default"} -> ${input.activeAuthAccountId ?? "default"}; new trajectory started, prior trajectory preserved`
      : undefined
  const driverNotes = [
    ...(recoveryNote === undefined ? [] : [recoveryNote]),
    ...(switchNote === undefined ? [] : [switchNote]),
  ]
  // MH-63: a deliberate `#variant` resolving to the bound trajectory's
  // current state acknowledges its actual resolution — the requested
  // variant, the resolved outcome and the evidence — rather than
  // replaying a frozen receipt or saying nothing at all.
  if (switchVerdict.kind === "none" && switchVerdict.outcome !== undefined) {
    const resolved = switchVerdict.outcome
    const evidence =
      resolved.kind === "substituted"
        ? `substituted "${resolved.substitution}"`
        : resolved.kind === "alias"
          ? `alias via "${resolved.aliasSource}"`
          : "exact"
    const effort = resolved.effortViaFacet ?? resolved.resolvedEffort
    driverNotes.push(
      `[switched] selection "${wireModel ?? "?"}" resolved "${resolved.wireModelId}" (${evidence}${effort === undefined ? "" : `; effort "${effort}"`}) — already applied on the bound trajectory`,
    )
  }
  // Each bridge result the plan carried is delivered exactly once; the
  // ledger settles it before the sent marker commits the prompt.
  for (const callId of plan.bridgeCalls ?? []) bridgePendingFor(runtime, key).settle(callId, "delivered")
  const text = plan.text
  const sourceMessageID = plan.consumedInputs.at(-1) ?? stampRead.stamp.rows.at(-1)?.id ?? `msg_${childSessionID}`

  // REQ-HARN-14 amended: the queued rows THIS admission serves are the
  // ones whose planted prompt texts appear in this turn's delivered
  // delta — call-identity matching, never positional. Their planted
  // selections mediate like the verified claim below (the claim wins
  // over the unverified header), and `consume` removes exactly those
  // rows once the sent marker commits the folded prompt.
  const deliveredIds = new Set([
    ...plan.consumedInputs.filter((id) => !(bound?.consumedInputs ?? []).includes(id)),
    ...(plan.replayedInputs ?? []),
  ])
  const served = runtime.options.servedCalls?.(
    childSessionID,
    stampRead.stamp.rows
      .filter((row) => deliveredIds.has(row.id) && row.kind === "user")
      .map((row) => row.text),
  )
  const explicitModel = served?.matched.find((row) => row.selection !== undefined)?.selection ?? wireModel

  return { kind: "ready" as const, freshTrajectory, plan, driverNotes, text, sourceMessageID, deliveredIds, served, explicitModel }
}

export const prepareAdmissionSeed = async (runtime: ProviderRuntime, input: {
  readonly freshTrajectory: boolean
  readonly systemPromptViaTopLevel?: boolean
  readonly deferSeedBudget?: boolean
  readonly prefetchedCreationPolicy?: { readonly policy?: NativeCreationPolicy; readonly error?: unknown }
  readonly bound: SessionBinding | undefined
  readonly activeAuthAccountId?: string
  readonly key?: string
  readonly childSessionID: string
  readonly requestTag: string | undefined
  readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly explicitModel: string | undefined
  readonly plan: Extract<ReturnType<typeof planSeed>, { kind: "deliver" }>
  readonly preservedBridgeCalls?: readonly string[]
  readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly call: LanguageModelV3CallOptions
  readonly text: string
  readonly switchVerdict: SwitchVerdict
  readonly requestedModel: string | undefined
  readonly release: () => void
}) => {
  const { freshTrajectory, bound, childSessionID, requestTag, parentage, explicitModel, stampRead, call, switchVerdict, requestedModel, release } = input
  let { plan, text } = input
  let prefetchedCreationPolicy = input.prefetchedCreationPolicy
  if (prefetchedCreationPolicy === undefined && freshTrajectory && runtime.options.creationPolicy !== undefined) {
    // A bound child's fresh trajectory (switch verdict or
    // foreignResume) reaches this consume with no planted claim —
    // the context hook only plants for unbound checkpoints. The
    // composed seam plants the new generation's claim here, inside
    // the same admission window and before any foreign write; its
    // failure propagates pre-spawn, never deferred into a minted
    // session that must refuse.
    // The replant re-asserts this trajectory generation's claim on
    // every bound fresh-trajectory admission. The cell's request
    // provenance — never a post-hoc checkpoint reconstruction —
    // discriminates: this request's own plant stands (consumed, never
    // replaced), a live rival's row refuses named, an abandoned row
    // retires so the authorized replant lands.
    if (bound !== undefined) await runtime.options.freshTrajectoryPolicy?.(childSessionID, requestTag)
    try {
      const policy =
        typeof runtime.options.creationPolicy === "function"
          ? await runtime.options.creationPolicy(childSessionID, requestTag)
          : runtime.options.creationPolicy
      const configuredModel = policy?.model !== undefined
      if (policy?.thinking !== undefined && runtime.options.profile.thinkingFacet === false &&
        (parentage.kind !== "child" || bound !== undefined || explicitModel !== undefined || !configuredModel)) {
        journal(runtime, {
          event: "thinking-reject",
          childSession: childSessionID,
          foreignSession: "",
          requested: policy.thinking,
          reason: "profile has no thinking facet",
        })
        throw new CreationAdmissionRefusal(
          `native delegation: thinking '${policy.thinking}' requested for child ${childSessionID} failed creation admission — profile has no thinking facet`,
        )
      }
      prefetchedCreationPolicy = { policy }
    } catch (err) {
      // A clean catalog refusal rethrows pre-spawn verbatim — the
      // record never exists and the child stays retryable. Internal
      // refusals arrive typed (`CreationAdmissionRefusal`); external
      // policy throwers have no access to that class, so the legacy
      // refusal vocabulary remains their channel (the retired-thinking
      // gate's `thinking-refused` text, REQ-SETUP-13). Every other
      // fault defers: the engine/session ordering stays unchanged (a
      // local spawn failure still preempts), and `admitInitSettings`
      // rethrows the deferred error inside the marked-record path —
      // the bound identity persists with `creationRefusal` stamped,
      // never as a silently-usable marker.
      if (
        err instanceof CreationAdmissionRefusal ||
        /thinking-refused|retired.*thinking|profile has no thinking facet/i.test(
          err instanceof Error ? err.message : String(err),
        )
      ) {
        throw err
      }
      prefetchedCreationPolicy = { error: err }
    }
  }

  // SET-14 (REQ-SETUP-27): the fresh trajectory's operator section
  // freezes HERE — the creation policy's own frozen fold — and lands
  // on the admitted row before any send, so a later bound turn either
  // replays the same frozen bytes once (lost marker) or none (marked).
  // When creation delivers the systemPrompt (dialect `_meta` or the
  // advertised top-level field), omit duplicating operator text in Turn 1.
  const promptRows = promptProjection(call.prompt)
  const baselineSystem = promptRows[0]?.role === "system" ? promptRows[0].text : ""
  const roleParts = [baselineSystem, ...stampRead.stamp.role.updates].filter((part) => part.trim() !== "")
  const roleSystemText = roleParts.length > 0 ? roleParts.join("\n\n") : undefined
  const operatorSection = freshTrajectory ? operatorInstructionsSection(prefetchedCreationPolicy?.policy?.instructions) : undefined
  if (input.deferSeedBudget === true && freshTrajectory) {
    return { kind: "ready" as const, prefetchedCreationPolicy, operatorSection, roleSystemText, plan, text }
  }
  const deliversViaSession =
    runtime.options.profile.dialect.sessionSystemPromptMeta !== undefined || input.systemPromptViaTopLevel === true
  const deliversOperatorViaSessionMeta = operatorSection !== undefined && deliversViaSession

  // NBR-06 + ADR-18B protected-tail seed budgeting: resolve any explicit
  // verified bound before finalizing the seed or bound catch-up payload so
  // older tool outputs / middle turns trim cleanly (preserving `head + latest/pending`),
  // pausing strictly when the irreducible payload still exceeds an explicit bound.
  const needsSeedBoundCheck = freshTrajectory || (plan.catchUpRows ?? []).length > 0
  let seedBound: { readonly tokens: number; readonly source: string } | undefined
  const ownedBoundForSeed = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const seedAccountId = freshTrajectory ? input.activeAuthAccountId : ownedBoundForSeed?.accountId
  if (needsSeedBoundCheck) {
    const boundPolicy = prefetchedCreationPolicy?.policy ??
      (freshTrajectory || typeof runtime.options.creationPolicy === "function" || runtime.options.creationPolicy === undefined
        ? undefined
        : runtime.options.creationPolicy)
    if (!freshTrajectory && typeof runtime.options.creationPolicy === "function") {
      journal(runtime, { event: "catch-up-bound-skipped", session: childSessionID, reason: "function-policy" })
    }
    seedBound = await runtime.switchSupport.seedContextBound(
      childSessionID,
      (switchVerdict.kind === "switch" ? switchVerdict.resolvedModel : undefined) ?? explicitModel ?? requestedModel,
      boundPolicy,
      seedAccountId,
    )
  }

  const inlineOperator = operatorSection !== undefined && !deliversOperatorViaSessionMeta ? operatorSection : undefined
  const targetBudgetChars = resolveSeedCharBudget(seedBound)
  const ownedBound = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const preserved = new Set(input.preservedBridgeCalls ?? plan.bridgeCalls ?? [])
  const preservedList = [...preserved]
  if (freshTrajectory && (input.systemPromptViaTopLevel === true || inlineOperator !== undefined || (seedBound !== undefined && plan.text.length > targetBudgetChars))) {
    const reservedTailChars = input.key === undefined
      ? 0
      : collectSeedBridgeResults(runtime, {
          key: input.key,
          bound,
          call,
          ...(preservedList.length === 0 ? {} : { preservedBridgeCalls: preservedList }),
        }).reduce((sum, carrier) => sum + 2 + bridgeResultBlock(carrier).length, 0)
    const replanned = planSeed({
      stamp: stampRead.stamp,
      prompt: promptRows,
      priorCursor: bound?.consumedInputs ?? [],
      ...(ownedBound?.inputDispositions === undefined ? {} : { dispositions: ownedBound.inputDispositions }),
      ...(ownedBound?.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: ownedBound.replayableCancelledInputs }),
      requireHistory: bound !== undefined,
      ...(inlineOperator === undefined ? {} : { operator: inlineOperator }),
      roleDeliveredViaSessionMeta: deliversViaSession,
      escapeSlashCommands: runtime.options.profile.dialect.escapeSlashCommands === true,
      ...(seedBound === undefined ? {} : { seedBound }),
      ...(reservedTailChars > 0 ? { reservedTailChars } : {}),
    })
    if (replanned.kind === "deliver") {
      const seededPlan = input.key !== undefined
        ? appendSeedBridgeResults(runtime, {
          key: input.key,
          bound,
          call,
          plan: replanned,
          ...(preservedList.length === 0 ? {} : { preservedBridgeCalls: preservedList }),
        })
        : replanned
      plan = seededPlan
      text = seededPlan.text
    } else if (input.systemPromptViaTopLevel === true) {
      release()
      if (replanned.kind === "idle") return stoppedIdle(runtime, childSessionID, replanned.reason)
      journal(runtime, { event: "paused", reason: replanned.reason, session: childSessionID })
      return stoppedError(new Error(`native delegation: ${replanned.reason} — paused with no foreign effects`))
    }
  } else if (!freshTrajectory && (plan.catchUpRows ?? []).length > 0 && seedBound !== undefined && plan.text.length > targetBudgetChars) {
    const replanned = planDelivery({
      stamp: stampRead.stamp,
      prompt: promptRows,
      delivered: bound?.consumedInputs ?? [],
      ...(ownedBound?.inputDispositions === undefined ? {} : { dispositions: ownedBound.inputDispositions }),
      ...(ownedBound?.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: ownedBound.replayableCancelledInputs }),
      catchUp: ownedBound?.catchUpRows ?? [],
      ...(ownedBound?.roleDelivery === undefined ? {} : { roleDelivery: ownedBound.roleDelivery }),
      ...(ownedBound?.operator === undefined ? {} : { operator: ownedBound.operator }),
      ...(ownedBound?.operatorDelivery === undefined ? {} : { operatorDelivery: ownedBound.operatorDelivery }),
      escapeSlashCommands: runtime.options.profile.dialect.escapeSlashCommands === true,
      seedBound,
      ...(isBridgeEnabled(runtime.options.bridge) && ownedBound?.bridge?.enabled === true && input.key !== undefined
        ? {
            bridge: {
              results: readBridgeResults(call.prompt),
              pending: (callId: string) => preserved.has(callId) || runtime.bridgePendings.get(input.key!)?.pending(callId) !== undefined,
              owned: isBridgeOwnedTool,
            },
          }
        : {}),
    })
    if (replanned.kind === "deliver") {
      plan = replanned
      text = replanned.text
    }
  }

  if (plan.seedTrimmed !== undefined) {
    journal(runtime, {
      event: "seed-budget-trimmed",
      session: childSessionID,
      omittedRows: plan.seedTrimmed.omittedRows,
      trimmedToolOutputs: plan.seedTrimmed.trimmedToolOutputs,
      maxChars: plan.seedTrimmed.maxChars,
      finalChars: plan.seedTrimmed.finalChars,
      fallbackBudget: DEFAULT_FALLBACK_SEED_CHAR_BUDGET,
    })
  }

  if (needsSeedBoundCheck) {
    const estimate = Math.ceil(plan.text.length / 4)
    if (seedBound !== undefined && estimate > seedBound.tokens) {
      release()
      journal(runtime, {
        event: "paused",
        reason: `oversized-transcript-seed-${seedBound.source}`,
        session: childSessionID,
        estimate,
        bound: seedBound.tokens,
      })
      return stoppedError(
        new Error(`native delegation: transcript seed for ${childSessionID} is ~${estimate} tokens against a ${seedBound.tokens}-token ${seedBound.source} bound — paused with no foreign effects`),
      )
    }
  }

  return { kind: "ready" as const, prefetchedCreationPolicy, operatorSection, roleSystemText, plan, text }
}
