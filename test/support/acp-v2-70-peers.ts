import { createHash } from "node:crypto"
import type { QualificationReceipt } from "../../src/core/harness-bundle"

export const SYNTHETIC_QUAL_OBSERVED = "2026-12-24T11:00:00.000Z"
export const SYNTHETIC_QUAL_EXPIRES = "2027-01-24T12:00:00.000Z"

export const computeSyntheticEvidenceDigest = (
  receipt: Omit<QualificationReceipt, "evidenceDigest">,
): string =>
  createHash("sha256")
    .update(
      Buffer.from(
        JSON.stringify([
          "negative/v1",
          receipt.harnessId,
          receipt.publisher,
          receipt.version,
          receipt.target,
          receipt.variant,
          receipt.executableSha256,
          receipt.dependencyDigest,
          receipt.launchDigest,
          receipt.hostVersion,
          receipt.enforcementRevision,
          receipt.protocolVersion,
          receipt.dialectId,
          receipt.accountScope,
          receipt.authContextDigest,
          receipt.policyDigest,
          receipt.effectiveMode,
          receipt.action,
          receipt.guarantee,
          receipt.control,
          receipt.expiresAt,
          receipt.witness.observedAt,
          receipt.witness.attempted,
          receipt.witness.askObserved,
          receipt.witness.deniedBeforeEffect,
          receipt.witness.beforeSha256,
          receipt.witness.afterSha256,
        ]),
        "utf8",
      ),
    )
    .digest("hex")

export const signSyntheticReceipt = (
  base: Omit<QualificationReceipt, "evidenceDigest">,
): QualificationReceipt => ({
  ...base,
  evidenceDigest: computeSyntheticEvidenceDigest(base),
})
