import type { SessionFormCreateInput } from "@opencode/client"

export interface ElicitationQuestionInput {
  readonly sessionID: string
  readonly message: string
  readonly requestedSchema?: Readonly<Record<string, unknown>>
  readonly signal?: AbortSignal
}

export type ElicitationOutcome =
  | { readonly action: "accept"; readonly content: Record<string, unknown> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" }

export interface HostFormBridge {
  ask(input: ElicitationQuestionInput): Promise<ElicitationOutcome>
  observeEvent?(event: unknown): boolean
  dispose?(): void
}

export interface SessionFormDomain {
  readonly create?: (input: SessionFormCreateInput) => Promise<unknown>
  readonly get?: (input: { readonly sessionID: string; readonly formID: string }) => Promise<unknown>
  readonly cancel?: (input: { readonly sessionID: string; readonly formID: string }) => Promise<void>
}

type FormField = SessionFormCreateInput["fields"][number]

const FORM_POLL_INTERVAL_MS = 50
const FORM_WAIT_TIMEOUT_MS = 300_000

const asRec = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined

const schemaToFormFields = (
  message: string,
  schema: Readonly<Record<string, unknown>> | undefined,
): SessionFormCreateInput["fields"] => {
  const props = asRec(schema?.properties)
  const reqList = Array.isArray(schema?.required) ? schema.required : []
  const requiredKeys = new Set(reqList.filter((item): item is string => typeof item === "string"))
  const fields: FormField[] = []
  if (props !== undefined) {
    for (const [key, rawProp] of Object.entries(props)) {
      const prop = asRec(rawProp)
      if (prop === undefined) continue
      const title = typeof prop.title === "string" ? prop.title : key
      const description = typeof prop.description === "string" ? prop.description : undefined
      const required = requiredKeys.has(key)
      const base = {
        key,
        title,
        ...(description === undefined ? {} : { description }),
        ...(required ? { required: true } : {}),
      }
      if (prop.type === "boolean") {
        fields.push({ ...base, type: "boolean" })
        continue
      }
      if (prop.type === "integer" || prop.type === "number") {
        fields.push({ ...base, type: prop.type })
        continue
      }
      const rawOneOf = Array.isArray(prop.oneOf) ? prop.oneOf : undefined
      const oneOfOptions = rawOneOf
        ?.flatMap((item) => {
          const entry = asRec(item)
          const value = entry?.const
          if (typeof value !== "string" && typeof value !== "number") return []
          const label = typeof entry?.title === "string" && entry.title.trim() !== "" ? entry.title : String(value)
          return [{ value: String(value), label }]
        })
      const rawEnum = Array.isArray(prop.enum) ? prop.enum : undefined
      const enumOptions = rawEnum
        ?.filter((v): v is string | number => typeof v === "string" || typeof v === "number")
        .map((v) => ({ value: String(v), label: String(v) }))
      const options = oneOfOptions !== undefined && oneOfOptions.length > 0 ? oneOfOptions : enumOptions
      fields.push({
        ...base,
        type: "string",
        ...(options !== undefined && options.length > 0 ? { options } : {}),
      })
    }
  }
  const [first, ...rest] = fields
  if (first !== undefined) return [first, ...rest]
  return [{ key: "response", type: "string", title: message !== "" ? message : "Response", required: true }]
}

// OpenCode v2.4.6 FormState:
//   { status: "pending" }
//   | { status: "answered"; answer: FormAnswer }
//   | { status: "cancelled"; message?: string }
const extractOutcomeFromForm = (raw: unknown): ElicitationOutcome | undefined => {
  const rec = asRec(raw)
  if (rec === undefined) return undefined
  const state = asRec(rec.state)
  const status = typeof state?.status === "string" ? state.status : typeof rec.status === "string" ? rec.status : undefined
  if (status === "cancelled" || status === "canceled") return { action: "cancel" }
  if (status === "rejected" || status === "declined") return { action: "decline" }
  if (status === "answered") {
    const answer = asRec(state?.answer) ?? asRec(rec.answer)
    return answer !== undefined ? { action: "accept", content: answer } : { action: "decline" }
  }
  return undefined
}

export const createHostFormBridge = (session: { readonly form?: SessionFormDomain } | undefined): HostFormBridge | undefined => {
  if (session === undefined || typeof session.form?.create !== "function") return undefined
  const pendingWaiters = new Map<string, (outcome: ElicitationOutcome) => void>()

  const resolveWaiter = (formID: string, outcome: ElicitationOutcome): boolean => {
    const settle = pendingWaiters.get(formID)
    if (settle === undefined) return false
    pendingWaiters.delete(formID)
    settle(outcome)
    return true
  }

  return {
    observeEvent: (event: unknown): boolean => {
      const rec = asRec(event)
      if (rec === undefined) return false
      const type = typeof rec.type === "string" ? rec.type : undefined
      if (type !== "form.replied" && type !== "form.cancelled") return false
      const data = asRec(rec.data)
      const formID = typeof data?.id === "string" ? data.id : undefined
      if (formID === undefined) return false
      if (type === "form.cancelled") {
        resolveWaiter(formID, { action: "cancel" })
        return true
      }
      const answer = asRec(data?.answer)
      resolveWaiter(formID, answer !== undefined ? { action: "accept", content: answer } : { action: "decline" })
      return true
    },
    dispose: (): void => {
      for (const [formID, settle] of [...pendingWaiters.entries()]) {
        pendingWaiters.delete(formID)
        settle({ action: "cancel" })
      }
    },
    ask: async ({ sessionID, message, requestedSchema, signal }) => {
      const form = session.form
      const create = form?.create
      if (typeof create !== "function" || signal?.aborted === true) {
        return { action: signal?.aborted ? "cancel" : "decline" }
      }
      const get = typeof form?.get === "function" ? form.get.bind(form) : undefined
      const cancel = typeof form?.cancel === "function" ? form.cancel.bind(form) : undefined
      try {
        const created = await create.call(form, {
          sessionID,
          title: message.trim() !== "" ? message : "Input required",
          fields: schemaToFormFields(message, requestedSchema),
        })
        const immediate = extractOutcomeFromForm(created)
        if (immediate !== undefined) return immediate
        const formID = typeof asRec(created)?.id === "string" ? String(asRec(created)?.id) : undefined
        if (formID === undefined) return { action: "decline" }

        return await new Promise<ElicitationOutcome>((resolve) => {
          let settled = false
          let pollTimer: ReturnType<typeof setInterval> | undefined
          let timeoutTimer: ReturnType<typeof setTimeout> | undefined
          const finish = (outcome: ElicitationOutcome): void => {
            if (settled) return
            settled = true
            pendingWaiters.delete(formID)
            if (pollTimer !== undefined) clearInterval(pollTimer)
            if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
            signal?.removeEventListener("abort", onAbort)
            resolve(outcome)
          }
          const cancelOnHost = (): void => {
            if (cancel !== undefined) void cancel({ sessionID, formID }).catch(() => {})
          }
          const onAbort = (): void => {
            cancelOnHost()
            finish({ action: "cancel" })
          }
          pendingWaiters.set(formID, finish)
          signal?.addEventListener("abort", onAbort, { once: true })
          if (signal?.aborted) {
            onAbort()
            return
          }
          const checkGet = (): void => {
            if (get === undefined || settled) return
            void get({ sessionID, formID }).then(
              (detail) => {
                const outcome = extractOutcomeFromForm(detail)
                if (outcome !== undefined) finish(outcome)
              },
              () => {},
            )
          }
          checkGet()
          if (get !== undefined) {
            pollTimer = setInterval(checkGet, FORM_POLL_INTERVAL_MS)
            if (typeof pollTimer === "object" && pollTimer !== null && "unref" in pollTimer && typeof pollTimer.unref === "function") {
              pollTimer.unref()
            }
          }
          timeoutTimer = setTimeout(() => {
            cancelOnHost()
            finish({ action: "decline" })
          }, FORM_WAIT_TIMEOUT_MS)
          if (typeof timeoutTimer === "object" && timeoutTimer !== null && "unref" in timeoutTimer && typeof timeoutTimer.unref === "function") {
            timeoutTimer.unref()
          }
        })
      } catch {
        return { action: "decline" }
      }
    },
  }
}
