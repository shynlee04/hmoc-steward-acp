import type { ProviderDispatchCell } from "./dispatch-cell"
import type { HarnessRegistration } from "./native-registration"

export interface RegisteredHarness {
  readonly registration: HarnessRegistration
  readonly cell: ProviderDispatchCell
}

export interface ProviderRegistrations {
  add(registration: HarnessRegistration, cell: ProviderDispatchCell): void
  remove(harnessId: string): void
  byHarness(harnessId: string): RegisteredHarness | undefined
  byProvider(providerID: string | undefined): RegisteredHarness | undefined
  entries(): IterableIterator<[string, RegisteredHarness]>
}

export const createProviderRegistrations = (): ProviderRegistrations => {
  const records = new Map<string, RegisteredHarness>()
  return {
    add: (registration, cell) => {
      records.set(registration.harness, { registration, cell })
    },
    remove: (harnessId) => {
      records.delete(harnessId)
    },
    byHarness: (harnessId) => records.get(harnessId),
    byProvider: (providerID) => providerID === undefined
      ? undefined
      : [...records.values()].find((record) => record.registration.provider === providerID),
    entries: () => records.entries(),
  }
}
