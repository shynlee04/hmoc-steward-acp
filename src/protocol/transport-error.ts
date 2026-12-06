export type V2RequestFailure =
  | { readonly kind: "session-not-found" | "auth-required" | "request-cancelled" | "invalid-params" | "unsupported-method" | "connection-closed" | "schema-mismatch" | "protocol-error" }
  | { readonly kind: "json-rpc"; readonly code: number }

export class V2TransportError extends Error {
  readonly failure: V2RequestFailure

  constructor(failure: V2RequestFailure) {
    super(`ACP v2 transport refused: ${failure.kind}`)
    this.name = "V2TransportError"
    this.failure = failure
  }
}
