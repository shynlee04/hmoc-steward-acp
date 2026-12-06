import type { NativeSessionParentage } from "../../src/core/permission-policy"

// The verified-topology fixtures for the driver's required
// `sessionParentage` read: `verifiedChild` is the default every child-
// lifecycle test admits under; `rootSession`/`unverifiable` pin the
// other two parentage kinds explicitly.
export const verifiedChildParentage =
  (parentID = "ses_parent0000000000000099") =>
  async (sessionID: string): Promise<NativeSessionParentage> =>
    sessionID === parentID ? { kind: "root" } : { kind: "child", parentID }

export const rootParentage = async (): Promise<NativeSessionParentage> => ({ kind: "root" })

export const unverifiableParentage =
  (reason = "session row absent") =>
  async (): Promise<NativeSessionParentage> => ({ kind: "unknown", reason })
