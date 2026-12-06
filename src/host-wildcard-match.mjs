// Verbatim mirror of the host's util/wildcard.ts `Wildcard.match`
// (OpenCode v2.2.7, tag fedc6f208aa2bd54c1019227214568083f6380ad), shared
// by src, bin/ and scripts/ as the single evaluator — scope admission, the
// armed foreign boundary and native permission coverage all
// evaluate through this one copy and never carry a second. Anchored ^…$;
// only `*` and `?` wildcard; `\`→`/` folds on BOTH pattern and input
// (wildcardNormalize is that shared fold); every other regex metachar is
// an escaped literal; a trailing ` *` becomes `( .*)?` so the bare prefix
// matches; compiled "s" on POSIX, "si" on win32. `platform` is the
// injectable process.platform identity — omitted reads the running
// process through the cross-OS seam (CS-SEAM-01).
import { isWindowsPlatform } from "./cross-os-platform.mjs"

export const wildcardNormalize = (value) => value.replaceAll("\\", "/")

export const wildcardMatch = (input, pattern, platform) => {
  const normalized = wildcardNormalize(input)
  let escaped = wildcardNormalize(pattern)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"
  return new RegExp(`^${escaped}$`, isWindowsPlatform(platform) ? "si" : "s").test(normalized)
}
