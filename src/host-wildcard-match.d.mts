// Type declarations for src/host-wildcard-match.mjs — the single verbatim
// host Wildcard.match mirror contract. Keep in sync with the .mjs exports.

// The `\`→`/` fold Wildcard.match applies to both pattern and input; the
// foreign permission coverage shares this normalization.
export function wildcardNormalize(value: string): string

// Verbatim host Wildcard.match semantics: anchored ^…$; `*`/`?` wildcards
// only; escaped literals otherwise; trailing ` *` matches the bare prefix;
// "si" on win32, "s" elsewhere. `platform` omitted reads the running
// process via the cross-OS seam.
export function wildcardMatch(input: string, pattern: string, platform?: string): boolean
