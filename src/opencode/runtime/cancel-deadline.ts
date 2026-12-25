const DEFAULT_ABORT_SETTLE_WAIT_MS = 5_000
const DEFAULT_SESSION_CANCEL_SETTLE_MS = 5_000
const DEFAULT_STEER_SETTLE_DEADLINE_MS = 15_000

export const abortSettleWaitMs = (): number => {
  const raw = Number(process.env.HMOC_ABORT_SETTLE_WAIT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ABORT_SETTLE_WAIT_MS
}

export const sessionCancelSettleMs = (): number => {
  for (const key of ["HMOC_CANCEL_SETTLE_MS", "ND_SESSION_CANCEL_SETTLE_MS"] as const) {
    const raw = Number(process.env[key])
    if (Number.isFinite(raw) && raw > 0) return raw
  }
  return DEFAULT_SESSION_CANCEL_SETTLE_MS
}

// REQ-HARN-14 amended: bounded wait for session/cancel settlement so an
// unresponsive foreign side surfaces ambiguity instead of pinning the session.
export const steerSettleDeadlineMs = (): number => {
  const raw = Number(process.env.ND_STEER_SETTLE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STEER_SETTLE_DEADLINE_MS
}

export const awaitBounded = async (work: Promise<unknown>, deadlineMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadlineMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const raceBoundedInterruptible = async (
  waiter: Promise<unknown> | undefined,
  ms: number,
  signal?: AbortSignal,
): Promise<void> => {
  if (signal?.aborted || ms <= 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const bounded = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref?.()
    if (signal !== undefined) {
      onAbort = () => resolve()
      signal.addEventListener("abort", onAbort, { once: true })
    }
  })
  try {
    await (waiter !== undefined ? Promise.race([waiter.then(() => undefined, () => undefined), bounded]) : bounded)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort)
  }
}
