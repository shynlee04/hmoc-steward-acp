import type {
  ReadTextFileParams,
  ReadTextFileResult,
  WriteTextFileParams,
  WriteTextFileResult,
} from "../acp"
import { isWindowsPlatform, resolveCrossOsEnv } from "../cross-os-platform"
import {
  authorizeLexicalAndCanonical,
  defaultFsIo,
  ensureLiveTurn,
  MAX_NATIVE_FS_READ_BYTES,
  reverifyCanonicalWriteTarget,
  type NativeFsMediatorOptions,
} from "./native-fs-paths"

export {
  defaultFsIo,
  type NativeFsAssertInput,
  type NativeFsIo,
  type NativeFsMediatorOptions,
  type NativeFsPermissionSource,
  type NativeLiveTurn,
} from "./native-fs-paths"

export interface NativeFsMediator {
  readonly onReadTextFile: (params: ReadTextFileParams) => Promise<ReadTextFileResult>
  readonly onWriteTextFile: (params: WriteTextFileParams) => Promise<WriteTextFileResult>
}

function sliceReadContent(
  content: string,
  line: number | null | undefined,
  limit: number | null | undefined,
): string {
  if (line === undefined || line === null) {
    if (limit === undefined || limit === null) return content
  }
  if (limit === 0) return ""
  const startIndex = line === undefined || line === null || line <= 1 ? 0 : line - 1
  const lines = content.split("\n")
  if (startIndex >= lines.length) return ""
  const endIndex = limit === undefined || limit === null ? lines.length : startIndex + limit
  return lines.slice(startIndex, endIndex).join("\n")
}

export function createNativeFsMediator(options: NativeFsMediatorOptions): NativeFsMediator {
  const io = options.io ?? defaultFsIo
  const rawPlatform = options.platform ?? resolveCrossOsEnv().platform
  const platform: "darwin" | "linux" | "win32" = isWindowsPlatform(rawPlatform)
    ? "win32"
    : rawPlatform === "linux"
      ? "linux"
      : "darwin"

  const writeQueues = new Map<string, Promise<void>>()
  const enqueueWrite = (key: string, run: () => Promise<void>): Promise<void> => {
    const tail = writeQueues.get(key) ?? Promise.resolve()
    const next = tail.then(run, run)
    writeQueues.set(key, next)
    const drop = () => {
      if (writeQueues.get(key) === next) writeQueues.delete(key)
    }
    void next.then(drop, drop)
    return next
  }

  return {
    onReadTextFile: async (params: ReadTextFileParams): Promise<ReadTextFileResult> => {
      const live = ensureLiveTurn(options.resolveLiveTurn, params.sessionId)
      const authorizedPath = await authorizeLexicalAndCanonical(
        params.sessionId,
        params.path,
        "read",
        live,
        options,
        io,
        platform,
      )
      ensureLiveTurn(options.resolveLiveTurn, params.sessionId, live)
      const rawContent = await io.readFile(authorizedPath)
      if (Buffer.byteLength(rawContent, "utf8") > MAX_NATIVE_FS_READ_BYTES) {
        throw Object.assign(new Error(`native fs mediation refused: file exceeds ${MAX_NATIVE_FS_READ_BYTES}-byte limit`), { code: -32602 })
      }
      ensureLiveTurn(options.resolveLiveTurn, params.sessionId, live)
      return {
        content: sliceReadContent(rawContent, params.line, params.limit),
      }
    },

    onWriteTextFile: async (params: WriteTextFileParams): Promise<WriteTextFileResult> => {
      const live = ensureLiveTurn(options.resolveLiveTurn, params.sessionId)
      const authorizedPath = await authorizeLexicalAndCanonical(
        params.sessionId,
        params.path,
        "edit",
        live,
        options,
        io,
        platform,
      )
      ensureLiveTurn(options.resolveLiveTurn, params.sessionId, live)
      await enqueueWrite(authorizedPath, async () => {
        ensureLiveTurn(options.resolveLiveTurn, params.sessionId, live)
        await reverifyCanonicalWriteTarget(
          params.sessionId,
          params.path,
          authorizedPath,
          live,
          options,
          io,
          platform,
        )
        ensureLiveTurn(options.resolveLiveTurn, params.sessionId, live)
        await io.writeFile(authorizedPath, params.content)
      })
      return {}
    },
  }
}
