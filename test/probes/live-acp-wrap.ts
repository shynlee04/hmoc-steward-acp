#!/usr/bin/env bun
// Wire-logging pass-through for a real `devin acp` — the live journey's
// DEVIN_BIN. Forwards argv and stdio untouched to DEVIN_REAL_BIN (default
// `devin`) while recording every newline-delimited frame in LIVE_ACP_LOG
// using the same {"direction","msg"} shape fake-acp.ts writes, so the
// nd-assert.sh wire patterns port between fake and real drives. Direction
// is the agent's view: "in" = client→agent, "out" = agent→client.
//
// Non-JSON lines (banner noise, --version / -p shims) record as
// {"direction","raw"} so the log stays a faithful byte-level transcript.
// Nothing here interprets, retries, or alters the wire — the evidence it
// writes is exactly what real Devin said.

import { appendFileSync } from "node:fs"

const REAL = process.env.DEVIN_REAL_BIN ?? "devin"
const LOG = process.env.LIVE_ACP_LOG

const record = (direction: "in" | "out", line: string) => {
  if (!LOG) return
  let msg: Record<string, unknown>
  try {
    msg = { direction, msg: JSON.parse(line) as Record<string, unknown> }
  } catch {
    msg = { direction, raw: line }
  }
  appendFileSync(LOG, JSON.stringify(msg) + "\n")
}

const proc = Bun.spawn([REAL, ...process.argv.slice(2)], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "inherit",
  env: process.env,
})

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    try {
      proc.kill(signal)
    } catch {}
  })
}

const decodeLines = async (stream: ReadableStream<Uint8Array>, sink: (line: string) => void) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    pending += decoder.decode(value, { stream: true })
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline === -1) break
      sink(pending.slice(0, newline))
      pending = pending.slice(newline + 1)
    }
  }
  pending += decoder.decode()
  if (pending.length > 0) sink(pending)
}

const upstream = decodeLines(proc.stdout, (line) => {
  record("out", line)
  process.stdout.write(line + "\n")
})

const downstream = (async () => {
  const reader = Bun.stdin.stream().getReader()
  const decoder = new TextDecoder()
  let pending = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    proc.stdin.write(value)
    pending += decoder.decode(value, { stream: true })
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline === -1) break
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      if (line.length > 0) record("in", line)
    }
  }
  pending += decoder.decode()
  if (pending.length > 0) record("in", pending)
  proc.stdin.end()
})()

const code = await proc.exited
await upstream
process.exit(code)
