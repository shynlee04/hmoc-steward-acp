// SET-16 (REQ-SETUP-28): shared drives for the resume pause contract —
// the nonce a paused verdict names to the caller, and the `<native-resume>`
// control artifact the caller resolves with.
export const pauseNonceOf = (notice: string): string => {
  const match = /\bpause: ([0-9a-f]{16})\b/.exec(notice)
  if (match === null) throw new Error(`expected a pause nonce in the notice: ${notice}`)
  return match[1]!
}

export const resumeMarker = (body: Record<string, unknown>): string => `<native-resume>${JSON.stringify(body)}</native-resume>`
