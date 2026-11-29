import type { TokenPersister } from "./token-persister";

export type { TokenPersister } from "./token-persister";
export { localStorageTokenPersister } from "./local-storage-token-persister";
export { inMemoryTokenPersister } from "./in-memory-token-persister";

async function unavailableInBrowser(): Promise<never> {
  throw new Error(
    "The filesystem token persister is not available in browsers.",
  );
}

export const nodeFsTokenPersister: TokenPersister = {
  load: unavailableInBrowser,
  save: unavailableInBrowser,
  clear: unavailableInBrowser,
};
