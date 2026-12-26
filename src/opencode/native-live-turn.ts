export interface NativeLiveTurnSource {
  readonly type: "tool"
  readonly messageID: string
  readonly id: string
}

export interface NativeLiveTurn {
  readonly nativeSessionID: string
  readonly agent?: string
  readonly cwd: string
  readonly turnId: string | number
  readonly signal?: AbortSignal
  readonly source?: NativeLiveTurnSource
  readonly cancelTurn?: (reason?: "steer") => Promise<void> | void
  readonly settled?: Promise<void>
}
