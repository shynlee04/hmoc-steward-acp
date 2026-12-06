export interface CompositeModelRef {
  readonly id: string
  readonly variant?: string
}

export const splitCompositeSelection = (ref: string): CompositeModelRef => {
  const hash = ref.indexOf("#")
  return hash === -1 ? { id: ref } : { id: ref.slice(0, hash), variant: ref.slice(hash + 1) }
}
