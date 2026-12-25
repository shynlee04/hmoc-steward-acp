import { asPlainRecord } from "../protocol/plain-record"

export type DurableSeqParse =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly seq: number }
  | { readonly kind: "invalid" }

export type InterruptSequenceKind = "start" | "terminal" | "interrupt" | "step" | "other"

export type InterruptSequenceDecision =
  | {
      readonly kind: "drop"
      readonly reason: "replayed" | "invalid-seq" | "stale-seq"
      readonly highWater: number | undefined
    }
  | {
      readonly kind: "accept"
      readonly highWater: number | undefined
      readonly advanced: boolean
      readonly authorizeDurableInterrupt: boolean
      readonly seq?: number
    }

export const parseDurableSeq = (event: unknown): DurableSeqParse => {
  const rec = asPlainRecord(event)
  if (rec === undefined) return { kind: "invalid" }
  if (!Object.hasOwn(rec, "durable")) return { kind: "absent" }
  const durable = asPlainRecord(rec.durable)
  if (durable === undefined) return { kind: "invalid" }
  if (!Object.hasOwn(durable, "seq")) return { kind: "absent" }
  const seq = durable.seq
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return { kind: "invalid" }
  return { kind: "valid", seq }
}

export const transitionInterruptSequence = (
  currentHighWater: number | undefined,
  input: {
    readonly eventKind: InterruptSequenceKind
    readonly parsedSeq: DurableSeqParse
    readonly replayed: boolean
  },
): InterruptSequenceDecision => {
  if (input.replayed) {
    return { kind: "drop", reason: "replayed", highWater: currentHighWater }
  }
  if (input.parsedSeq.kind === "invalid") {
    return { kind: "drop", reason: "invalid-seq", highWater: currentHighWater }
  }
  if (input.parsedSeq.kind === "absent") {
    return {
      kind: "accept",
      highWater: currentHighWater,
      advanced: false,
      authorizeDurableInterrupt: false,
    }
  }
  const { seq } = input.parsedSeq
  if (currentHighWater !== undefined && seq <= currentHighWater) {
    return { kind: "drop", reason: "stale-seq", highWater: currentHighWater }
  }
  if (input.eventKind === "start" || input.eventKind === "terminal" || input.eventKind === "interrupt") {
    return {
      kind: "accept",
      highWater: seq,
      advanced: true,
      authorizeDurableInterrupt: input.eventKind === "interrupt",
      seq,
    }
  }
  return {
    kind: "accept",
    highWater: currentHighWater,
    advanced: false,
    authorizeDurableInterrupt: false,
    seq,
  }
}
