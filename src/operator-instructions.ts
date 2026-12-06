// SET-14 (REQ-SETUP-27): the saved `instructions` facet's frozen
// operator section. `OperatorInstructions` is the two-layer carrier —
// global text first, project text second, each under its own labelled
// subheading; absent or empty layers contribute nothing and neither is
// ever masked. The section is frozen plugin-configured text delivered
// once per trajectory under its own marker — strictly distinct from the
// host's automatic role-instruction updates (separate labelled section,
// separate revision semantics, never one implied authority).

import { createHash } from "node:crypto"

export interface OperatorInstructions {
  readonly global?: string
  readonly project?: string
}

// The rendered section plus its once-per-trajectory delivery digest. The
// digest's preimage domain is the two-layer carrier alone — never the
// role marker's {agent, system, updates} — so a role revision can never
// imply an operator revision or vice versa.
export interface OperatorSection {
  readonly text: string
  readonly digest: string
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

export const operatorInstructionsDigest = (instructions: OperatorInstructions): string =>
  sha256(JSON.stringify({ global: instructions.global ?? null, project: instructions.project ?? null }))

// Renders the additive block, or `undefined` when no layer carries text —
// empty operator facets produce no artifact.
export const operatorInstructionsSection = (instructions: OperatorInstructions | undefined): OperatorSection | undefined => {
  if (instructions === undefined) return undefined
  const layers = [
    ...(typeof instructions.global === "string" && instructions.global !== ""
      ? [`[operator saved instructions — global scope]\n${instructions.global}`]
      : []),
    ...(typeof instructions.project === "string" && instructions.project !== ""
      ? [`[operator saved instructions — project scope]\n${instructions.project}`]
      : []),
  ]
  if (layers.length === 0) return undefined
  return { text: layers.join("\n"), digest: operatorInstructionsDigest(instructions) }
}
