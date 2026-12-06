import type { FrozenAppliedReceipts } from "../../continuation-provenance"
import { type NativeSelectionStamp, completeNativeSelectionReceipt } from "../selection-provenance"
import type { ProviderRuntime } from "./state"

const journalFallbackKinds = new Set([
  "ask",
  "outcome",
  "error",
  "refuse",
  "bridge-dropped",
  "foreign-subagent-replay-prompt-failed",
  "foreign-subagent-stranded-replay-aborted",
])

export const journal = (runtime: ProviderRuntime, entry: Record<string, unknown>): void => {
  if (runtime.options.bridgeJournal === undefined) {
    if (journalFallbackKinds.has(typeof entry.event === "string" ? entry.event : "")) {
      try {
        console.error(`[native delegation] ${JSON.stringify({ t: "bridge", ...entry })}`)
      } catch { }
    }
    return
  }
  try {
    runtime.options.bridgeJournal({ t: "bridge", ...entry })
  } catch {
    const kind = typeof entry.event === "string" ? entry.event : "unknown"
    if (runtime.journalSinkFailures.has(kind)) return
    runtime.journalSinkFailures.add(kind)
    console.error(`[native delegation] journal sink rejected ${kind}: ${JSON.stringify({ t: "bridge", ...entry })}`)
  }
}

export const recordSelection = (
  runtime: ProviderRuntime,
  stamp: NativeSelectionStamp | undefined,
  receipts: FrozenAppliedReceipts | undefined,
): void => {
  if (stamp === undefined || runtime.options.onSelection === undefined || runtime.activeSelectionReceipts.has(stamp.id)) return
  runtime.activeSelectionReceipts.add(stamp.id)
  try {
    runtime.options.onSelection(completeNativeSelectionReceipt(stamp, receipts))
  } catch (error) {
    console.error(`[native delegation] selection sink rejected ${stamp.id}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export const forgetSelection = (runtime: ProviderRuntime, selectionID: string | undefined): void => {
  if (selectionID !== undefined) runtime.activeSelectionReceipts.delete(selectionID)
}
