import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import type { SessionBinding, SessionBindingRead } from "../provider-types"
import { PENDING_SWITCH_PREFIX, readSessionBindingDocument, switchedOutKeyFor, BINDING_PREFIX, ROOT_BINDING_PREFIX } from "./binding-format"
import { journal } from "./journal"
import { mapGet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export type SessionBindingMutation = (current: SessionBindingRead) => SessionBinding | undefined

// MH-26: every durable binding write folds the freshest serving witness
// observed this lifetime onto the record — the live map wins over a
// carried-over field so a newer turn's label overwrites an older one.
// Provenance channels are never touched.
const writeBinding = async (runtime: ProviderRuntime, key: string, proposed: SessionBinding | SessionBindingMutation): Promise<void> => {
  let record = typeof proposed === "function" ? undefined : proposed
  // Continuity: a canonical write that replaces another harness's row is a
  // harness switch. Preserve the replaced row before the overwrite lands,
  // so the previous trajectory remains a record — never deleted, cancelled
  // or prompted. Pending-switch candidates are transient and say nothing
  // about the canonical row they may later promote over.
  if (!key.startsWith(PENDING_SWITCH_PREFIX)) {
    const previous = await runtime.options.storage
      .get(key)
      .then((raw) => readSessionBindingDocument(raw))
      .catch(() => undefined)
    if (typeof proposed === "function") {
      if (previous === undefined) throw new Error(`native delegation: cannot read foreign-subagent binding at ${key}`)
      record = proposed(previous)
    }
    if (record === undefined) return
    if (previous === undefined || previous.kind === "corrupt") {
      journal(runtime, {
        event: "switch", outcome: "preserve-refused", childSession: record.childSessionID,
        harness: record.harness, cause: previous === undefined ? "unreadable" : "corrupt",
      })
      throw new Error(
        `native delegation: canonical write for ${record.childSessionID} cannot read the row it would replace — refused before the overwrite so no prior trajectory is lost`,
      )
    }
    if (
      previous.kind === "ok" &&
      (previous.binding.harness !== record.harness || previous.binding.foreignSessionID !== record.foreignSessionID)
    ) {
      const preserveKey = switchedOutKeyFor(previous.binding.childSessionID, previous.binding.harness, previous.binding.foreignSessionID)
      if (!runtime.preservedCanonicalSwitches.has(preserveKey)) {
        try {
          // A row already preserved at this exact trajectory key is immutable
          // history — retain it verbatim rather than overwrite it.
          const existing = await runtime.options.storage.get(preserveKey)
          if (existing === undefined) await runtime.options.storage.set(preserveKey, previous.record)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          journal(runtime, {
            event: "switch", outcome: "preserve-refused", childSession: record.childSessionID,
            replacedHarness: previous.binding.harness, harness: record.harness, cause: "write-failed",
          })
          throw new Error(
            `native delegation: canonical write for ${record.childSessionID} cannot preserve ${preserveKey} — refused before the overwrite (${detail})`,
          )
        }
        runtime.preservedCanonicalSwitches.add(preserveKey)
        journal(runtime, {
          event: "switch",
          outcome: "preserved",
          childSession: record.childSessionID,
          replacedHarness: previous.binding.harness,
          harness: record.harness,
        })
      }
    }
  }
  if (record === undefined) return
  // Live evidence folds only while this record's child still owns the
  // foreign claim on the current engine — a re-minted id claimed by
  // another child must never leak its serving witness into this row.
  const recordAccountId = isOwnedTrajectoryBinding(record) ? record.accountId : runtime.childAccountIds.get(record.childSessionID)
  const recordScoped = isOwnedTrajectoryBinding(record) || runtime.childAccountIds.has(record.childSessionID)
  const ownsLiveClaim = mapGet(runtime.foreignToChild, record.foreignSessionID, recordAccountId, recordScoped) === record.childSessionID
  const witness = (ownsLiveClaim ? mapGet(runtime.servingWitnesses, record.foreignSessionID, recordAccountId, recordScoped) : undefined) ?? record.servingWitness
  await runtime.options.storage.set(key, {
    ...record,
    ...(witness === undefined ? {} : { servingWitness: witness }),
  })
  // The write landed — the record's keyspace is now durable truth, so
  // the admitted-key cache may name it (F3). A pending-switch candidate
  // is durable but NOT canonical: it never answers `readSessionBinding`.
  if (!key.startsWith(PENDING_SWITCH_PREFIX)) runtime.admittedKeys.set(record.childSessionID, key)
}

export const persistBinding = (runtime: ProviderRuntime, key: string, record: SessionBinding | SessionBindingMutation): Promise<void> => {
  if (!key.startsWith(BINDING_PREFIX) && !key.startsWith(ROOT_BINDING_PREFIX)) return writeBinding(runtime, key, record)
  const previous = runtime.bindingWrites.get(key)
  const write = previous === undefined ? writeBinding(runtime, key, record) : previous.catch(() => {}).then(() => writeBinding(runtime, key, record))
  runtime.bindingWrites.set(key, write)
  return write.finally(() => {
    if (runtime.bindingWrites.get(key) === write) runtime.bindingWrites.delete(key)
  })
}

// NBR-02: binding read-back for sessions this lifetime admitted uses the
// recorded keyspace; a cold read (fresh driver, never-admitted session)
// probes `root-bindings/` then the child-only `bindings/` — a corrupt row
// never falls through to the other namespace.
export const readSessionBinding = async (runtime: ProviderRuntime, sessionID: string): Promise<{ readonly read: SessionBindingRead; readonly key: string }> => {
  const known = runtime.admittedKeys.get(sessionID)
  if (known !== undefined) return { read: readSessionBindingDocument(await runtime.options.storage.get(known)), key: known }
  const rootKey = `${ROOT_BINDING_PREFIX}${sessionID}`
  const root = readSessionBindingDocument(await runtime.options.storage.get(rootKey))
  if (root.kind !== "absent") return { read: root, key: rootKey }
  const childKey = `${BINDING_PREFIX}${sessionID}`
  return { read: readSessionBindingDocument(await runtime.options.storage.get(childKey)), key: childKey }
}
