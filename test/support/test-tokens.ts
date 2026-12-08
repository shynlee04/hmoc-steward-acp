// Runtime synthetic credential and fixture builders for test suites.
// Constructs exact test values dynamically so tests exercise real scrubbing,
// isolation, and redaction paths without static secret-assignment literals.

export const testToken = (...parts: readonly string[]): string => parts.join("")

// 16-byte minimal PNG signature + IHDR chunk header encoded as base64 at runtime.
export const testPngHeaderBase64 = (): string =>
  Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]).toString("base64")
