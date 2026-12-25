// Pure, Node-importable true-conflict classifier and secret-redacted diagnostic
// report builder (ADR-17D Part 2 / ACP-V2-18). Zero imports so both plain
// Node.js (`bin/hmoc-steward-acp.mjs`) and TypeScript (`src/delegation/`)
// share one taxonomy and redactor (`src/core/conflict-diagnostics.d.mts`).

export const COMPAT_CONFLICT_ISSUE_URL =
  "https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml"

export const TRUE_CONFLICT_KINDS = Object.freeze([
  "provider-collision", "host-contract-missing", "acp-protocol-incompatible", "mode-uri-unrecognized",
  "permission-hook-mismatch", "protocol-schema-mismatch", "jsonc-edit-invariant", "upstream-drift-conflict",
])

export const RECOVERABLE_FAULT_KINDS = Object.freeze([
  "binary-missing", "missing-binary", "signed-out", "auth-required", "quota", "quota-exhausted",
  "user-denied", "network-transient", "workspace-excluded", "optional-hook-absent", "unknown-option-key",
])

const OS_ARCH_TEMPLATE_OPTIONS = new Set([
  "darwin-arm64", "darwin-x64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64",
])

const DIAG_HINT = "Run `node bin/hmoc-steward-acp.mjs --diagnostics` from your checkout and attach the redacted report to the compatibility issue."
const missingBinaryRule = Object.freeze({
  severity: "recoverable",
  summary: (c) =>
    c.harness
      ? `Harness "${c.harness}" executable was not found on PATH or fallback locations`
      : "Required CLI executable was not found on PATH",
  nextStep: (c) =>
    c.harness
      ? `Install the "${c.harness}" CLI or set its binary path in OpenCode settings / /acp-harnesses.`
      : "Install OpenCode v2 (>=2.1.4 <3) and ensure it is on PATH.",
})
const conflictRule = (templateConflictKind, summary, nextStep = () => DIAG_HINT) =>
  Object.freeze({ severity: "true-conflict", templateConflictKind, summary, nextStep })
const recoverableRule = (summary, nextStep) => Object.freeze({ severity: "recoverable", summary, nextStep })
const authRule = (verb) =>
  recoverableRule(
    (c) => `Harness${c.harness ? ` "${c.harness}"` : ""} ${verb}`,
    (c) => `Complete vendor login or OpenCode /connect${c.harness ? ` for "${c.harness}"` : ""}, then retry.`,
  )
const quotaRule = recoverableRule(
  (c) => `Harness${c.harness ? ` "${c.harness}"` : ""} reported a usage quota or rate limit`,
  () => "Wait for quota reset, switch accounts/models, or check your vendor subscription limits.",
)

const FAULT_CATALOG = Object.freeze({
  "provider-collision": conflictRule(
    "provider-collision",
    (c) => `Provider ID "${c.provider ?? c.harness ?? "unknown"}" is already owned by an external provider${c.owner ? ` (${c.owner})` : ""}`,
    () => `Disable or remove the conflicting provider plugin, or ${DIAG_HINT}`,
  ),
  "host-contract-missing": conflictRule(
    "host-contract-missing",
    (c) =>
      c.contract
        ? `OpenCode host is missing required contract "${c.contract}"`
        : `OpenCode host${c.opencodeVersion ? ` (${c.opencodeVersion})` : ""} does not satisfy the required v2 contract`,
    () => `Upgrade OpenCode to a supported v2 release (>=2.1.4 <3), or ${DIAG_HINT}`,
  ),
  "acp-protocol-incompatible": conflictRule("acp-protocol-incompatible", (c) => `Harness${c.harness ? ` "${c.harness}"` : ""} returned an incompatible ACP protocol response`),
  "mode-uri-unrecognized": conflictRule("mode-uri-unrecognized", (c) => `Harness${c.harness ? ` "${c.harness}"` : ""} advertised an unrecognized ACP session mode URI`),
  "permission-hook-mismatch": conflictRule("permission-hook-mismatch", (c) => `OpenCode permission hook contract mismatched${c.contract ? ` on "${c.contract}"` : ""}`),
  "protocol-schema-mismatch": conflictRule("acp-protocol-incompatible", (c) => `Harness${c.harness ? ` "${c.harness}"` : ""} emitted an unexpected ACP schema payload`),
  "jsonc-edit-invariant": conflictRule("Other / Unknown", () => "Installer JSONC edit validation invariant failed; config file was left unchanged"),
  "upstream-drift-conflict": conflictRule("Other / Unknown", (c) => `Upstream CLI/protocol drift conflict detected${c.harness ? ` for "${c.harness}"` : ""}`),
  "binary-missing": missingBinaryRule,
  "missing-binary": missingBinaryRule,
  "signed-out": authRule("is signed out"),
  "auth-required": authRule("requires authentication"),
  quota: quotaRule,
  "quota-exhausted": quotaRule,
  "user-denied": recoverableRule(() => "Action was declined by user permission choice", () => "Approve the permission request in OpenCode if you want the Harness to perform that action."),
  "network-transient": recoverableRule(() => "Transient network error while contacting upstream service", () => "Check local network/proxy connectivity and retry the turn."),
  "workspace-excluded": recoverableRule(() => "Current workspace directory is excluded from Hivemind Steward activation", () => "Open a non-excluded project directory to use Hivemind Steward providers."),
  "optional-hook-absent": recoverableRule((c) => `Optional OpenCode host hook unavailable${c.detail ? ` (${c.detail})` : ""}`, () => "All core Harnesses remain active; upgrade OpenCode if you want this optional hook enabled."),
  "unknown-option-key": recoverableRule((c) => `Unrecognized plugin option key ignored${c.detail ? ` (${c.detail})` : ""}`, () => "Remove the unrecognized option key from opencode.json or update hmoc-steward-acp."),
})

const SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:token|key|secret|auth|authorization|password|passwd|pwd|sig|signature|credential|cred|session|sessionid|sid|jwt|bearer|code|oauth|apikey|api_key|access_token|refresh_token|id_token|client_secret|private_key)$|(?:access|refresh|id|auth|session|api|client|private)(?:Token|Key|Secret|Id|Signature|Credential)$|^(?:x-amz-(?:security-token|signature|credential))$/i

const EMBEDDED_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>'"`)\]]+/gi
const RAW_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi
const RAW_SENSITIVE_PAIR_RE = /([?&#])([^=?&#\s]+)=([^&#\s]*)/g
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g
const AUTH_HEADER_RE = /\b(Authorization[ \t]*:[ \t]*)(?!<REDACTED>)(?:(?:Bearer|Basic|Token)[ \t]+)?(["'`]?)[^\s"'`,;]+\2/gi
const BEARER_TOKEN_RE = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi
const BASIC_TOKEN_RE = /\bBasic[ \t]+(?=[A-Za-z0-9+/=]{12,})(?:[A-Za-z0-9+/]*[0-9+/=][A-Za-z0-9+/=]*)/g
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,1024}\.eyJ[A-Za-z0-9_-]{10,1024}\.[A-Za-z0-9_-]{10,1024}/g
const VENDOR_TOKEN_RE =
  /sk-ant-api\d{2}-[A-Za-z0-9_-]{20,256}|\b(?:sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,256}|gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|glpat-[A-Za-z0-9_-]{20,64}|xox[bpoas]-[A-Za-z0-9-]{10,128}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|xai-[A-Za-z0-9_-]{16,256}|AIza[0-9A-Za-z_-]{20,128}|ya29\.[0-9A-Za-z._-]{12,256}|npm_[A-Za-z0-9]{20,128})/g
const SECRET_ASSIGN_RE =
  /(\b[A-Za-z0-9_.-]*(?:authorization|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?token|password|passwd|credential|secret|token)[ \t]*(?:=|:(?!\/\/))[ \t]*)(["'`]?)([^\s"'`,;{}[\]()<>&=#]{8,})\2/gi
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const UNSUPPORTED_HOOK_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "ERR_UNSUPPORTED", "UNSUPPORTED_HOOK", "UNKNOWN_HOOK"])
const UNSUPPORTED_HOOK_NAMES = new Set(["UnsupportedOperation", "NotImplementedError", "NotSupportedError"])
const UNSUPPORTED_HOOK_MSG_RE = /(?:unsupported|unknown|unrecognized|not\s+(?:supported|implemented)|invalid\s+hook)/i
const TRANSPORT_ERR_CODE_RE = /^(?:ECONN|ETIMEDOUT|EPIPE|ENET|EHOST|EAI_|ECANCELED|ERR_IPC|ERR_SOCKET|ERR_STREAM|ERR_HTTP|ABORT_ERR|EIO|EBADF|EACCES|EPERM|ENOMEM)/i
const TRANSPORT_ERR_NAME_RE = /^(?:AbortError|TimeoutError)$/i
const TRANSPORT_ERR_MSG_RE = /\b(?:ECONN(?:REFUSED|RESET|ABORTED)?|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ECANCELED|ABORT_ERR|ERR_IPC_\w+|ERR_SOCKET_\w+)\b/

export function isUnsupportedOptionalHookError(error) {
  if (error === null || error === undefined) return false
  const rec = typeof error === "object" ? error : undefined
  const cause = rec !== undefined && typeof rec.cause === "object" && rec.cause !== null ? rec.cause : undefined
  const codes = [rec?.code, cause?.code].filter((v) => typeof v === "string")
  const names = [rec?.name, cause?.name].filter((v) => typeof v === "string")
  const msg = typeof error === "string" ? error : typeof rec?.message === "string" ? rec.message : ""
  const causeMsg = typeof cause?.message === "string" ? cause.message : ""
  if (
    codes.some((c) => TRANSPORT_ERR_CODE_RE.test(c)) ||
    names.some((n) => TRANSPORT_ERR_NAME_RE.test(n)) ||
    TRANSPORT_ERR_MSG_RE.test(msg) ||
    TRANSPORT_ERR_MSG_RE.test(causeMsg)
  ) return false
  return codes.some((c) => UNSUPPORTED_HOOK_CODES.has(c)) || names.some((n) => UNSUPPORTED_HOOK_NAMES.has(n)) || UNSUPPORTED_HOOK_MSG_RE.test(msg)
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const sanitizeQuery = (raw) => {
  if (raw === "") return { changed: false, text: "" }
  let changed = false
  const parts = raw.split("&").map((segment) => {
    const eq = segment.indexOf("=")
    if (eq === -1) return segment
    const rawKey = segment.slice(0, eq)
    let decodedKey = rawKey
    try { decodedKey = decodeURIComponent(rawKey) } catch {}
    if (!SENSITIVE_KEY_RE.test(decodedKey.trim()) && !SENSITIVE_KEY_RE.test(rawKey.trim())) return segment
    changed = true
    return `${rawKey}=REDACTED`
  })
  return { changed, text: parts.join("&") }
}

const sanitizeHash = (rawHash) => {
  if (!rawHash.includes("=")) return { changed: false, text: rawHash }
  const q = rawHash.indexOf("?")
  if (q === -1) return sanitizeQuery(rawHash)
  const head = rawHash.slice(0, q)
  const cleanHead = head.includes("=") ? sanitizeQuery(head) : { changed: false, text: head }
  const cleanTail = sanitizeQuery(rawHash.slice(q + 1))
  return { changed: cleanHead.changed || cleanTail.changed, text: `${cleanHead.text}?${cleanTail.text}` }
}

const sanitizeUrlMatch = (raw) => {
  const trimmed = raw.trim()
  if (trimmed === "") return raw
  try {
    const parsed = new URL(trimmed)
    const hasUserinfo = parsed.username !== "" || parsed.password !== ""
    const rawSearch = parsed.search.startsWith("?") ? parsed.search.slice(1) : ""
    const cleanSearch = sanitizeQuery(rawSearch)
    const rawHash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : ""
    const cleanHash = sanitizeHash(rawHash)
    if (!hasUserinfo && !cleanSearch.changed && !cleanHash.changed) return raw
    const searchPart = cleanSearch.text === "" ? "" : `?${cleanSearch.text}`
    const hashPart = rawHash === "" ? "" : `#${cleanHash.text}`
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${searchPart}${hashPart}`
  } catch {
    return raw
      .replace(RAW_USERINFO_RE, "$1")
      .replace(RAW_SENSITIVE_PAIR_RE, (full, sep, key) => (SENSITIVE_KEY_RE.test(key.trim()) ? `${sep}${key}=REDACTED` : full))
  }
}

const collectHomeCandidates = (options) => {
  const variants = new Set()
  for (const item of [options?.homeDir, options?.env?.HOME, options?.env?.USERPROFILE]) {
    if (typeof item !== "string") continue
    const trimmed = item.trim().replace(/[\\/]+$/, "")
    if (trimmed.length < 3 || /^[A-Za-z]:$/.test(trimmed)) continue
    const posix = trimmed.replaceAll("\\", "/")
    const back = trimmed.replaceAll("/", "\\")
    variants.add(trimmed)
    variants.add(posix)
    variants.add(back)
    if (back.includes("\\")) variants.add(back.replaceAll("\\", "\\\\"))
    variants.add(encodeURI(posix))
    if (/^[A-Za-z]:\//.test(posix)) {
      variants.add(`/${posix}`)
      variants.add(`/${encodeURI(posix)}`)
    }
  }
  return [...variants].sort((a, b) => b.length - a.length)
}

export function redactDiagnosticText(text, options) {
  if (typeof text !== "string" || text === "") return ""
  let out = text
    .replace(PEM_BLOCK_RE, "<REDACTED_PRIVATE_KEY>")
    .replace(PEM_HEADER_RE, "<REDACTED_PRIVATE_KEY>")
    .replace(EMBEDDED_URL_RE, (match) => sanitizeUrlMatch(match))
    .replace(AUTH_HEADER_RE, "$1<REDACTED>")
    .replace(BEARER_TOKEN_RE, "Bearer <REDACTED>")
    .replace(BASIC_TOKEN_RE, "Basic <REDACTED>")
    .replace(JWT_RE, "<REDACTED_TOKEN>")
    .replace(VENDOR_TOKEN_RE, "<REDACTED_TOKEN>")
    .replace(SECRET_ASSIGN_RE, (full, prefix, quote, val) =>
      /^(?:<REDACTED|REDACTED|true|false|null|undefined)$/i.test(val) ? full : `${prefix}${quote}<REDACTED>${quote}`,
    )
    .replace(EMAIL_RE, "<REDACTED_EMAIL>")

  const isWin = options?.platform === "win32"
  for (const home of collectHomeCandidates(options)) {
    const flags = isWin || /^[A-Za-z]:[\\/]/.test(home) || /^\/[A-Za-z]:\//.test(home) ? "gi" : "g"
    out = out.replace(new RegExp(escapeRegExp(home), flags), "<HOME>")
  }
  return out
    .replace(/(file:\/\/(?:localhost)?)\/(?:(?:Users|home|mnt\/[A-Za-z]\/Users)|[A-Za-z](?::|%3A)\/Users)\/[^/\s"'`),;\]]+/gi, "$1<HOME>")
    .replace(/(^|[\s"'`=(,:;[{])[A-Za-z]:\\\\Users\\\\[^\\/\s"'`),;\]]+/gi, "$1<HOME>")
    .replace(/(^|[\s"'`=(,:;[{])[A-Za-z]:\\Users\\[^\\/\s"'`),;\]]+/gi, "$1<HOME>")
    .replace(/(^|[\s"'`=(,:;[{])[A-Za-z]:\/Users\/[^\\/\s"'`),;\]]+/gi, "$1<HOME>")
    .replace(/(^|[\s"'`=(,:;[{])\/Users\/[^/\s"'`),;\]]+/g, "$1<HOME>")
    .replace(/(^|[\s"'`=(,:;[{])\/home\/[^/\s"'`),;\]]+/g, "$1<HOME>")
    .replace(/(^|[\s"'`=(,:;[{])\/mnt\/[A-Za-z]\/Users\/[^/\s"'`),;\]]+/g, "$1<HOME>")
}

export function redactDiagnosticValue(value, options) {
  if (typeof value === "string") return redactDiagnosticText(value, options)
  if (Array.isArray(value)) return value.map((item) => redactDiagnosticValue(item, options))
  if (value !== null && typeof value === "object") {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      out[key] =
        SENSITIVE_KEY_RE.test(key) && (typeof entry === "string" || typeof entry === "number")
          ? "<REDACTED>"
          : redactDiagnosticValue(entry, options)
    }
    return out
  }
  return value
}

const templateOsArchFor = (platform, arch, isWsl) => {
  if (isWsl === true) return "WSL (Windows Subsystem for Linux)"
  const key = typeof platform === "string" && typeof arch === "string" ? `${platform}-${arch}` : ""
  return OS_ARCH_TEMPLATE_OPTIONS.has(key) ? key : undefined
}

const templateHarnessFor = (harness, harnessLabels) =>
  typeof harness === "string" &&
  harnessLabels !== null &&
  typeof harnessLabels === "object" &&
  Object.hasOwn(harnessLabels, harness) &&
  typeof harnessLabels[harness] === "string" &&
  harnessLabels[harness].trim() !== ""
    ? harnessLabels[harness]
    : "Multiple / Host Contract"

const boundField = (value, maxLen, redactOptions) =>
  typeof value === "string" && value.trim() !== ""
    ? redactDiagnosticText(value.trim(), redactOptions).slice(0, maxLen)
    : undefined

export function buildCompatConflictIssueUrl(input) {
  const entry = FAULT_CATALOG[input.kind]
  if (entry === undefined || entry.severity !== "true-conflict") {
    throw new TypeError(`Cannot build conflict issue URL for non-conflict fault kind "${String(input.kind)}"`)
  }
  const redactOptions = { homeDir: input.homeDir, env: input.env, platform: input.platform }
  const params = new URLSearchParams()
  params.set("conflict_kind", entry.templateConflictKind)
  const osArch = templateOsArchFor(input.platform, input.arch, input.isWsl)
  if (osArch !== undefined) params.set("os_arch", osArch)
  const opencodeVersion = boundField(input.opencodeVersion, 64, redactOptions)
  if (opencodeVersion !== undefined) params.set("opencode_version", opencodeVersion)
  if (input.harness !== undefined || input.kind === "host-contract-missing") {
    params.set("harness", templateHarnessFor(input.harness, input.harnessLabels))
  }
  const harnessVersion = boundField(input.harnessVersion, 64, redactOptions)
  if (harnessVersion !== undefined) params.set("harness_version", harnessVersion)
  const title = boundField(input.title, 120, redactOptions)
  if (title !== undefined) params.set("title", title.startsWith("[Compat]:") ? title : `[Compat]: ${title}`)
  return `${COMPAT_CONFLICT_ISSUE_URL}&${params.toString()}`
}

export function classifyDiagnosticFault(input) {
  if (input === null || typeof input !== "object" || !Object.hasOwn(FAULT_CATALOG, input.kind)) {
    throw new TypeError(`Unrecognized diagnostic fault kind: ${String(input?.kind)}`)
  }
  const spec = FAULT_CATALOG[input.kind]
  const redactOptions = { homeDir: input.homeDir, env: input.env, platform: input.platform }
  const cleanCtx = {
    harness: boundField(input.harness, 64, redactOptions),
    provider: boundField(input.provider, 64, redactOptions),
    owner: boundField(input.owner, 120, redactOptions),
    contract: boundField(input.contract, 80, redactOptions),
    opencodeVersion: boundField(input.opencodeVersion, 64, redactOptions),
    harnessVersion: boundField(input.harnessVersion, 64, redactOptions),
    detail: boundField(input.detail, 240, redactOptions),
  }
  const summary = redactDiagnosticText(spec.summary(cleanCtx), redactOptions).slice(0, 280)
  const nextStep = redactDiagnosticText(spec.nextStep(cleanCtx), redactOptions).slice(0, 280)

  if (spec.severity === "true-conflict") {
    const issueUrl = buildCompatConflictIssueUrl({
      ...input,
      title: input.title ?? `${input.kind}${cleanCtx.harness ? ` (${cleanCtx.harness})` : ""}`,
    })
    return {
      severity: "true-conflict",
      isTrueConflict: true,
      kind: input.kind,
      templateConflictKind: spec.templateConflictKind,
      summary,
      nextStep,
      issueUrl,
      ...(cleanCtx.harness === undefined ? {} : { harness: cleanCtx.harness }),
      ...(cleanCtx.provider === undefined ? {} : { provider: cleanCtx.provider }),
      ...(cleanCtx.owner === undefined ? {} : { owner: cleanCtx.owner }),
      ...(cleanCtx.contract === undefined ? {} : { contract: cleanCtx.contract }),
      ...(cleanCtx.detail === undefined ? {} : { detail: cleanCtx.detail }),
    }
  }
  return {
    severity: "recoverable",
    isTrueConflict: false,
    kind: input.kind,
    summary,
    nextStep,
    issueUrl: undefined,
    ...(cleanCtx.harness === undefined ? {} : { harness: cleanCtx.harness }),
    ...(cleanCtx.detail === undefined ? {} : { detail: cleanCtx.detail }),
  }
}

const OPENCODE_VERDICTS = new Set(["consistent", "newer", "mismatch", "unverified"])
const opencodeVerdictFor = (opencode) => {
  if (typeof opencode?.verdict === "string" && OPENCODE_VERDICTS.has(opencode.verdict)) return opencode.verdict
  if (opencode?.status === "missing") return "unverified"
  if (opencode?.status === "unsupported") return "mismatch"
  if (opencode?.status === "supported") return "consistent"
  return "unverified"
}

export function buildRedactedDiagnosticsReport(input, redactOptions) {
  const effectiveRedact = {
    homeDir: redactOptions?.homeDir,
    env: redactOptions?.env,
    platform: redactOptions?.platform ?? input.host?.platform,
  }
  const harnessLabels = input.harnessLabels ?? redactOptions?.harnessLabels
  const trueConflicts = []
  const recoverableStates = []
  const record = (v) => (v.severity === "true-conflict" ? trueConflicts.push(v) : recoverableStates.push(v))

  if (input.opencode?.status === "missing") {
    record(classifyDiagnosticFault({ kind: "binary-missing", detail: "opencode CLI not found", ...effectiveRedact }))
  } else if (input.opencode?.status === "unsupported") {
    record(
      classifyDiagnosticFault({
        kind: "host-contract-missing",
        opencodeVersion: input.opencode.detected ?? "unknown",
        platform: input.host?.platform,
        arch: input.host?.arch,
        isWsl: input.host?.isWsl,
        detail: `opencode ${input.opencode.detected ?? "unknown"} outside ${input.opencode.range ?? ">=2.1.4 <3"}`,
        ...effectiveRedact,
      }),
    )
  }
  for (const h of input.harnesses ?? []) {
    if (h.path === null || h.path === undefined) {
      record(classifyDiagnosticFault({ kind: "binary-missing", harness: h.id, ...effectiveRedact }))
    }
  }
  for (const rawConflict of input.conflicts ?? []) {
    record(
      classifyDiagnosticFault({
        platform: input.host?.platform,
        arch: input.host?.arch,
        isWsl: input.host?.isWsl,
        opencodeVersion: input.opencode?.detected ?? undefined,
        ...(harnessLabels === undefined ? {} : { harnessLabels }),
        ...rawConflict,
        ...effectiveRedact,
      }),
    )
  }

  const opencode = input.opencode === undefined ? undefined : { ...input.opencode, verdict: opencodeVerdictFor(input.opencode) }
  return redactDiagnosticValue(
    {
      schemaVersion: 1,
      package: input.package,
      host: input.host,
      opencode,
      harnesses: input.harnesses ?? [],
      ...(typeof input.configPath === "string" && input.configPath !== "" ? { targetConfig: input.configPath } : {}),
      ...(input.configError === undefined ? {} : { configError: input.configError }),
      ...(input.invalidClaims === undefined || input.invalidClaims.length === 0 ? {} : { invalidClaims: input.invalidClaims }),
      ...(input.runtimeVariantConflicts === undefined || input.runtimeVariantConflicts.length === 0 ? {} : { runtimeVariantConflicts: input.runtimeVariantConflicts }),
      ...(input.missingLocalSpecs === undefined || input.missingLocalSpecs.length === 0 ? {} : { missingLocalSpecs: input.missingLocalSpecs }),
      trueConflicts,
      recoverableStates,
      ...(trueConflicts.length > 0 ? { issueUrl: trueConflicts[0].issueUrl } : {}),
    },
    effectiveRedact,
  )
}

export function formatRedactedDiagnosticsMarkdown(report, redactOptions) {
  report = redactDiagnosticValue(report, redactOptions)
  const apps = report.opencode?.desktop?.apps ?? []
  const desktopLine =
    report.opencode?.desktop?.status === "evidence" && apps.length > 0
      ? apps.map((a) => `${a.app} (${a.version ?? "unknown"})`).join(", ")
      : `unknown (${report.opencode?.desktop?.reason ?? "unobserved"})`
  const lines = [
    `# ${report.package?.name ?? "hmoc-steward-acp"} diagnostics`,
    "",
    `- **Package:** ${report.package?.name ?? "hmoc-steward-acp"}@${report.package?.version ?? "unknown"}`,
    `- **Host:** ${report.host?.platform ?? "unknown"}/${report.host?.arch ?? "unknown"} (target: ${report.host?.target ?? "unknown"}, wsl: ${String(report.host?.isWsl === true)})`,
    `- **Runtimes:** node ${report.host?.nodeVersion ?? "unknown"}${report.host?.bunVersion ? `, bun ${report.host.bunVersion}` : ""}`,
    `- **OpenCode CLI:** status=${report.opencode?.status ?? "unknown"} verdict=${opencodeVerdictFor(report.opencode)} version=${report.opencode?.detected ?? "null"} range=${report.opencode?.range ?? ">=2.1.4 <3"} path=${report.opencode?.resolved ?? "null"}`,
    `- **OpenCode Desktop:** ${desktopLine}`,
    ...(typeof report.targetConfig === "string" && report.targetConfig !== "" ? [`- **Target config:** ${report.targetConfig}`] : []),
    "",
    "## Harnesses",
    "",
  ]
  for (const h of report.harnesses ?? []) {
    const dis = Array.isArray(h.disagreement) && h.disagreement.length > 0 ? ` disagreement=${h.disagreement.join(",")}` : ""
    lines.push(
      `- **${h.id}:** path=${h.path ?? "null"} detected=${h.detected ?? "null"} (${h.detectedDetail ?? "unknown"}) declared=${h.declared ?? "null"} verdict=${h.verdict ?? "unverified"}${dis}`,
    )
  }
  const cfgWarnings = [
    ...(Array.isArray(report.runtimeVariantConflicts) ? report.runtimeVariantConflicts.map((id) => `- **runtimeVariant conflict (${id}):** multiple plugin entries disagree; set one of "cli" or "language-server".`) : []),
    ...(Array.isArray(report.missingLocalSpecs) ? report.missingLocalSpecs.map((s) => `- **missing local plugin path spec:** ${s}`) : []),
  ]
  if (cfgWarnings.length > 0) lines.push("", "## Configuration Warnings", "", ...cfgWarnings)
  if (Array.isArray(report.trueConflicts) && report.trueConflicts.length > 0) {
    lines.push("", "## True Compatibility Conflicts", "")
    for (const c of report.trueConflicts) {
      lines.push(`- **${c.kind}:** ${c.summary}`, `  - Next step: ${c.nextStep}`, `  - Report: ${c.issueUrl}`)
    }
  }
  if (Array.isArray(report.recoverableStates) && report.recoverableStates.length > 0) {
    lines.push("", "## Recoverable Environment Notes", "")
    for (const r of report.recoverableStates) {
      lines.push(`- **${r.kind}:** ${r.summary} — ${r.nextStep}`)
    }
  }
  lines.push("", "## Redacted JSON", "", "```json", JSON.stringify(report, null, 2), "```")
  return redactDiagnosticText(lines.join("\n"), redactOptions)
}

export function formatDiagnosticsCliOutput(input, options) {
  const report = buildRedactedDiagnosticsReport(input, options)
  return options?.json === true ? JSON.stringify(report, null, 2) : formatRedactedDiagnosticsMarkdown(report, options)
}

export function formatEditInvariantFailure(input) {
  const pkg = input.packageName ?? "hmoc-steward-acp"
  const diagnosticsCmd =
    typeof input.diagnosticsCommand === "string" && input.diagnosticsCommand.trim() !== ""
      ? input.diagnosticsCommand.trim()
      : "node bin/hmoc-steward-acp.mjs --diagnostics"
  const verdict = classifyDiagnosticFault({
    kind: "jsonc-edit-invariant",
    detail: input.configPath,
    platform: input.platform,
    arch: input.arch,
    isWsl: input.isWsl,
    opencodeVersion: input.opencodeVersion,
    homeDir: input.homeDir,
  })
  return [
    `[${pkg}] internal edit validation failed — ${input.configPath} was left unchanged. Report this bug: ${verdict.issueUrl}`,
    `[${pkg}] attach redacted output from: ${diagnosticsCmd}`,
  ]
}
