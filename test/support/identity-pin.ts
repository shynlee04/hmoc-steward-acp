import { createHash } from "node:crypto"

export interface IdentityPin {
  readonly count: number
  readonly sha256: string
}

export const identityPin = (entries: Iterable<string>): IdentityPin => {
  const sorted = [...new Set(entries)].sort()
  return {
    count: sorted.length,
    sha256: createHash("sha256").update(JSON.stringify(sorted)).digest("hex"),
  }
}
