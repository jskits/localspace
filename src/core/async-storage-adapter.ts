import type { ReactNativeAsyncStorage } from '../types.js';

const ADAPTER_SOURCES_SYMBOL = Symbol.for(
  'localspace.asyncStorageAdapterSources.v3'
);

const getAdapterSourcesMap = (): WeakMap<
  ReactNativeAsyncStorage,
  ReactNativeAsyncStorage
> => {
  const scope = globalThis as Record<PropertyKey, unknown>;
  const existing = scope[ADAPTER_SOURCES_SYMBOL];
  if (existing instanceof WeakMap) {
    return existing as WeakMap<
      ReactNativeAsyncStorage,
      ReactNativeAsyncStorage
    >;
  }
  const created = new WeakMap<
    ReactNativeAsyncStorage,
    ReactNativeAsyncStorage
  >();
  try {
    Object.defineProperty(scope, ADAPTER_SOURCES_SYMBOL, {
      value: created,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return created;
  } catch {
    // Fall back to module-local WeakMap if globalThis is non-extensible or
    // the symbol slot is occupied by a non-matching non-configurable value.
    return created;
  }
};

const asyncStorageAdapterSources = getAdapterSourcesMap();

/**
 * Records the caller-supplied adapter behind an instance's frozen snapshot.
 */
export const setAsyncStorageAdapterSource = (
  snapshot: ReactNativeAsyncStorage,
  adapter: ReactNativeAsyncStorage
): void => {
  asyncStorageAdapterSources.set(
    snapshot,
    getAsyncStorageAdapterSource(adapter)
  );
};

/**
 * Returns the caller-supplied adapter behind an instance's frozen snapshot, so
 * instances configured with the same AsyncStorage can share driver state.
 */
export const getAsyncStorageAdapterSource = (
  adapter: ReactNativeAsyncStorage
): ReactNativeAsyncStorage =>
  asyncStorageAdapterSources.get(adapter) ?? adapter;
