// Shared MCP tool-name parsing (Claude `mcp__<server>__<tool>` and Cursor
// `use_tool` `<server>__<tool>`), owned at the foundation layer so both the
// wire dialects and core permission policy read one grammar.

export interface McpToolNameIdentity {
  readonly server: string
  readonly tool?: string
}

export const parseClaudeMcpName = (name: string | undefined): McpToolNameIdentity | undefined => {
  if (name === undefined || !name.startsWith("mcp__")) return undefined
  const rest = name.slice("mcp__".length)
  const sep = rest.indexOf("__")
  if (sep <= 0 || sep + 2 >= rest.length) return undefined
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) }
}

export const parseCursorUseToolMcp = (
  name: string | undefined,
  record: Readonly<Record<string, unknown>>,
): McpToolNameIdentity | undefined => {
  if (name !== "use_tool" && record._toolName !== "use_tool") return undefined
  for (const key of ["tool", "toolName", "tool_name", "name"] as const) {
    const val = record[key]
    if (typeof val !== "string") continue
    const trimmed = val.trim()
    const sep = trimmed.indexOf("__")
    if (sep > 0 && sep + 2 < trimmed.length) {
      return { server: trimmed.slice(0, sep), tool: trimmed.slice(sep + 2) }
    }
  }
  return undefined
}
