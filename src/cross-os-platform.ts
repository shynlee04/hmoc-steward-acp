// Cross-OS platform seam (MH-28 Wave 1, Module 1): the foundation-layer
// owner of F1–F11 — supported-target identity, env/roots/tilde, executable
// search and verification, managed-artifact layout and two-level
// integrity, bounded archive member reads, spawn-argv normalization,
// owned-subprocess termination, file URI conversion, the bounded
// `versionSpawn` local probe and macOS desktop bundle plist evidence.
//
// The implementation body is `cross-os-platform.mjs` — plain JavaScript
// over node builtins — so the packaged Node installer
// (bin/hmoc-steward-acp.mjs) consumes exactly this seam as
// distributable JS. This `.ts` file is the typed foundation surface every
// TypeScript caller imports; `cross-os-platform.d.mts` declares the shared
// contract. There is one implementation, never a per-runtime copy.
export * from "./cross-os-platform.mjs"
