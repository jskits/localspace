import type {
  BatchItems,
  BatchResponse,
  DbInfo,
  Driver,
  KeyValuePair,
  LocalSpaceConfig,
  LocalSpaceInstance,
  Serializer,
  TransactionMode,
  TransactionScope,
} from '../types.js';
import type { LocalSpaceErrorCode, LocalSpaceErrorDetails } from '../errors.js';
import { createLocalSpaceError, toLocalSpaceError } from '../errors.js';
import {
  chunkArray,
  normalizeBatchEntries,
  normalizeKey,
} from '../utils/helpers.js';
import serializer from '../utils/serializer.js';

type MemoryStore = Map<string, unknown>;

type MemoryDbInfo = DbInfo & {
  name: string;
  storeName: string;
  serializer: Serializer;
  store: MemoryStore;
};

type MemoryDriverContext = LocalSpaceInstance &
  Partial<Driver> & {
    _dbInfo: MemoryDbInfo;
    _config: LocalSpaceConfig;
    _defaultConfig: LocalSpaceConfig;
    ready(): Promise<void>;
    config(): LocalSpaceConfig;
  };

const DRIVER_NAME = 'memoryStorageWrapper';
type MemoryStoreScheduler = {
  tail: Promise<void>;
};
type SharedMemoryState = {
  databases: Map<string, Map<string, MemoryStore>>;
  schedulers: WeakMap<MemoryStore, MemoryStoreScheduler>;
  refCounts: WeakMap<MemoryStore, number>;
};

const MEMORY_STATE_SYMBOL = Symbol.for('localspace.memoryState.v3');

const getSharedMemoryState = (): SharedMemoryState => {
  const scope = globalThis as Record<PropertyKey, unknown>;
  const existing = scope[MEMORY_STATE_SYMBOL] as
    | Partial<SharedMemoryState>
    | undefined;
  if (
    existing &&
    existing.databases instanceof Map &&
    existing.schedulers instanceof WeakMap &&
    existing.refCounts instanceof WeakMap
  ) {
    return existing as SharedMemoryState;
  }
  const created: SharedMemoryState = {
    databases: new Map(),
    schedulers: new WeakMap(),
    refCounts: new WeakMap(),
  };
  try {
    Object.defineProperty(scope, MEMORY_STATE_SYMBOL, {
      value: created,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return created;
  } catch {
    return created;
  }
};

const sharedMemoryState = getSharedMemoryState();
const memoryDatabases = sharedMemoryState.databases;
const memoryStoreSchedulers = sharedMemoryState.schedulers;
const memoryStoreRefCounts = sharedMemoryState.refCounts;

const pruneStoreIfUnused = (name: string, storeName: string): void => {
  const database = memoryDatabases.get(name);
  if (!database) {
    return;
  }
  const store = database.get(storeName);
  if (!store) {
    return;
  }
  if (store.size === 0 && (memoryStoreRefCounts.get(store) ?? 0) <= 0) {
    database.delete(storeName);
    if (database.size === 0) {
      memoryDatabases.delete(name);
    }
  }
};

const getStoreScheduler = (store: MemoryStore): MemoryStoreScheduler => {
  const existing = memoryStoreSchedulers.get(store);
  if (existing) {
    return existing;
  }
  const created: MemoryStoreScheduler = { tail: Promise.resolve() };
  memoryStoreSchedulers.set(store, created);
  return created;
};

const runStoreOperation = <T>(
  store: MemoryStore,
  operation: () => Promise<T> | T
): Promise<T> => {
  const scheduler = getStoreScheduler(store);
  const result = scheduler.tail.then(operation);
  scheduler.tail = result.then(
    () => undefined,
    () => undefined
  );
  return result;
};

const withMemoryErrorContext = <T>(
  promise: Promise<T>,
  operation: string,
  details?: LocalSpaceErrorDetails,
  code: LocalSpaceErrorCode = 'OPERATION_FAILED'
): Promise<T> =>
  promise.catch((error) => {
    const message =
      error instanceof Error && error.message
        ? error.message
        : `memoryStorage ${operation} failed`;
    throw toLocalSpaceError(error, code, message, {
      driver: DRIVER_NAME,
      operation,
      ...(details ?? {}),
    });
  });

function requireName(config: LocalSpaceConfig): string {
  if (config.name) {
    return config.name;
  }
  throw createLocalSpaceError(
    'INVALID_CONFIG',
    'Memory storage database name is not configured.',
    { driver: DRIVER_NAME, configKey: 'name' }
  );
}

function requireStoreName(config: LocalSpaceConfig): string {
  if (config.storeName) {
    return config.storeName;
  }
  throw createLocalSpaceError(
    'INVALID_CONFIG',
    'Memory storage storeName is not configured.',
    { driver: DRIVER_NAME, configKey: 'storeName' }
  );
}

function getStore(name: string, storeName: string): MemoryStore {
  let database = memoryDatabases.get(name);
  if (!database) {
    database = new Map();
    memoryDatabases.set(name, database);
  }
  let store = database.get(storeName);
  if (!store) {
    store = new Map();
    database.set(storeName, store);
  }
  return store;
}

async function cloneValue<T>(value: T): Promise<T> {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }

  const serialized = await serializer.serialize(value);
  return serializer.deserialize(serialized) as T;
}

async function normalizeStoredValue<T>(value: T): Promise<T | null> {
  const normalized = value === undefined ? null : value;
  return cloneValue(normalized as T | null);
}

async function _initStorage(
  this: MemoryDriverContext,
  config: LocalSpaceConfig
): Promise<void> {
  const name = requireName(config);
  const storeName = requireStoreName(config);
  const store = getStore(name, storeName);
  memoryStoreRefCounts.set(store, (memoryStoreRefCounts.get(store) ?? 0) + 1);

  this._dbInfo = {
    ...config,
    name,
    storeName,
    serializer,
    store,
  };
}

async function _closeStorage(this: MemoryDriverContext): Promise<void> {
  const dbInfo = this._dbInfo;
  if (!dbInfo?.store) {
    return;
  }
  const nextCount = Math.max(0, (memoryStoreRefCounts.get(dbInfo.store) ?? 0) - 1);
  if (nextCount === 0) {
    memoryStoreRefCounts.delete(dbInfo.store);
    pruneStoreIfUnused(dbInfo.name, dbInfo.storeName);
  } else {
    memoryStoreRefCounts.set(dbInfo.store, nextCount);
  }
}

function clear(this: MemoryDriverContext): Promise<void> {
  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, () => {
        this._dbInfo.store.clear();
      })
    ),
    'clear'
  );

  return promise;
}

function getItem<T>(this: MemoryDriverContext, key: string): Promise<T | null> {
  const normalizedKey = normalizeKey(key);

  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, async () => {
        if (!this._dbInfo.store.has(normalizedKey)) {
          return null;
        }

        return cloneValue(this._dbInfo.store.get(normalizedKey) as T);
      })
    ),
    'getItem',
    { key: normalizedKey }
  );

  return promise;
}

function getItems<T>(
  this: MemoryDriverContext,
  keys: string[]
): Promise<BatchResponse<T>> {
  const normalizedKeys = keys.map((key) => normalizeKey(key));

  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, async () => {
        const results: BatchResponse<T> = [];
        const batchSize = this._dbInfo.maxBatchSize ?? normalizedKeys.length;

        for (const batch of chunkArray(normalizedKeys, batchSize)) {
          for (const key of batch) {
            if (!this._dbInfo.store.has(key)) {
              results.push({ key, value: null });
              continue;
            }

            const value = await cloneValue(this._dbInfo.store.get(key) as T);
            results.push({ key, value });
          }
        }

        return results;
      })
    ),
    'getItems',
    { keys: normalizedKeys }
  );

  return promise;
}

function iterate<T, U>(
  this: MemoryDriverContext,
  iterator: (value: T, key: string, iterationNumber: number) => U | Promise<U>
): Promise<U | undefined> {
  const promise = withMemoryErrorContext(
    this.ready().then(async () => {
      const store = this._dbInfo.store;
      // Snapshot keys once so concurrent readwrite transaction commits cannot
      // reset a live MapIterator into an infinite re-visit loop, while still
      // cloning values lazily per entry.
      const snapshotKeys = await runStoreOperation(store, () =>
        Array.from(store.keys())
      );
      let iterationNumber = 1;

      for (const key of snapshotKeys) {
        const entry = await runStoreOperation(store, async () => {
          if (!store.has(key)) {
            return null;
          }
          return { key, value: await cloneValue(store.get(key) as T) };
        });
        if (!entry) {
          continue;
        }

        const result = await iterator(
          entry.value,
          entry.key,
          iterationNumber++
        );
        if (result !== undefined) {
          return result;
        }
      }
      return undefined;
    }),
    'iterate'
  );

  return promise;
}

function key(this: MemoryDriverContext, n: number): Promise<string | null> {
  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(
        this._dbInfo.store,
        () => Array.from(this._dbInfo.store.keys())[n] ?? null
      )
    ),
    'key',
    { keyIndex: n }
  );

  return promise;
}

function keys(this: MemoryDriverContext): Promise<string[]> {
  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, () =>
        Array.from(this._dbInfo.store.keys())
      )
    ),
    'keys'
  );

  return promise;
}

function length(this: MemoryDriverContext): Promise<number> {
  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, () => this._dbInfo.store.size)
    ),
    'length'
  );

  return promise;
}

function removeItem(this: MemoryDriverContext, key: string): Promise<void> {
  const normalizedKey = normalizeKey(key);

  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, () => {
        this._dbInfo.store.delete(normalizedKey);
      })
    ),
    'removeItem',
    { key: normalizedKey }
  );

  return promise;
}

function removeItems(this: MemoryDriverContext, keys: string[]): Promise<void> {
  const normalizedKeys = keys.map((key) => normalizeKey(key));

  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, () => {
        const batchSize = this._dbInfo.maxBatchSize ?? normalizedKeys.length;

        for (const batch of chunkArray(normalizedKeys, batchSize)) {
          for (const key of batch) {
            this._dbInfo.store.delete(key);
          }
        }
      })
    ),
    'removeItems',
    { keys: normalizedKeys }
  );

  return promise;
}

function setItem<T>(
  this: MemoryDriverContext,
  key: string,
  value: T
): Promise<T> {
  const normalizedKey = normalizeKey(key);

  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, async () => {
        const normalizedValue = await normalizeStoredValue(value);
        this._dbInfo.store.set(normalizedKey, normalizedValue);
        return normalizedValue as T;
      })
    ),
    'setItem',
    { key: normalizedKey }
  );

  return promise;
}

function setItems<T>(
  this: MemoryDriverContext,
  items: BatchItems<T>
): Promise<BatchResponse<T>> {
  const normalized = normalizeBatchEntries(items);
  const itemKeys = normalized.map((entry) => entry.key);

  const promise = withMemoryErrorContext(
    this.ready().then(() =>
      runStoreOperation(this._dbInfo.store, async () => {
        const batchSize = this._dbInfo.maxBatchSize ?? normalized.length;
        const stored: BatchResponse<T> = [];

        for (const batch of chunkArray(normalized, batchSize)) {
          const payloads: Array<KeyValuePair<T | null>> = [];

          for (const entry of batch) {
            payloads.push({
              key: entry.key,
              value: await normalizeStoredValue(entry.value),
            });
          }

          for (const entry of payloads) {
            this._dbInfo.store.set(entry.key, entry.value);
            stored.push({ key: entry.key, value: entry.value as T });
          }
        }

        return stored;
      })
    ),
    'setItems',
    { keys: itemKeys }
  );

  return promise;
}

function dropInstance(
  this: MemoryDriverContext,
  options?: LocalSpaceConfig
): Promise<void> {
  const effectiveOptions: LocalSpaceConfig = { ...(options || {}) };

  const promise = withMemoryErrorContext(
    this.ready().then(async () => {
      const current = this._dbInfo;
      if (!effectiveOptions.name) {
        effectiveOptions.name = current.name;
        if (!effectiveOptions.storeName) {
          effectiveOptions.storeName = current.storeName;
        }
      }

      const name = effectiveOptions.name;
      if (!name) {
        throw createLocalSpaceError('INVALID_ARGUMENT', 'Invalid arguments', {
          driver: DRIVER_NAME,
          operation: 'dropInstance',
        });
      }

      const database = memoryDatabases.get(name);
      if (!database) {
        return;
      }

      const targetStoreName = effectiveOptions.storeName;
      if (targetStoreName) {
        const store = database.get(targetStoreName);
        if (store) {
          await runStoreOperation(store, () => store.clear());
          pruneStoreIfUnused(name, targetStoreName);
        }
        return;
      }

      const entries = Array.from(database.entries());
      await Promise.all(
        entries.map(async ([storeKey, store]) => {
          await runStoreOperation(store, () => store.clear());
          pruneStoreIfUnused(name, storeKey);
        })
      );
    }),
    'dropInstance',
    {
      name: options?.name ?? this._dbInfo.name,
      storeName: options?.storeName ?? this._dbInfo.storeName,
    }
  );

  return promise;
}

function runTransaction<T>(
  this: MemoryDriverContext,
  mode: TransactionMode,
  runner: (scope: TransactionScope) => Promise<T> | T
): Promise<T> {
  const promise = withMemoryErrorContext(
    this.ready().then(() => {
      if (mode !== 'readonly' && mode !== 'readwrite') {
        throw createLocalSpaceError(
          'INVALID_ARGUMENT',
          `Unsupported transaction mode: ${String(mode)}`,
          {
            driver: DRIVER_NAME,
            operation: 'runTransaction',
            transactionMode: String(mode),
          }
        );
      }

      const committedStore = this._dbInfo.store;
      return runStoreOperation(committedStore, async () => {
        const transactionStore =
          mode === 'readwrite' ? new Map(committedStore) : committedStore;

        const makeReadOnlyGuard = () => {
          if (mode === 'readonly') {
            throw createLocalSpaceError(
              'TRANSACTION_READONLY',
              'Transaction is readonly',
              {
                driver: DRIVER_NAME,
                operation: 'runTransaction',
                transactionMode: mode,
              }
            );
          }
        };

        const scope: TransactionScope = {
          get: async <V>(targetKey: string) => {
            const normalizedKey = normalizeKey(targetKey);
            if (!transactionStore.has(normalizedKey)) {
              return null;
            }
            return cloneValue(transactionStore.get(normalizedKey) as V);
          },
          set: async <V>(targetKey: string, value: V) => {
            makeReadOnlyGuard();
            const normalizedKey = normalizeKey(targetKey);
            const normalizedValue = await normalizeStoredValue(value);
            transactionStore.set(normalizedKey, normalizedValue);
            return normalizedValue as V;
          },
          remove: async (targetKey: string) => {
            makeReadOnlyGuard();
            transactionStore.delete(normalizeKey(targetKey));
          },
          keys: async () => Array.from(transactionStore.keys()),
          iterate: async <V, U>(
            iterator: (
              value: V,
              key: string,
              iterationNumber: number
            ) => U | Promise<U>
          ) => {
            let iterationNumber = 1;
            for (const [entryKey, entryValue] of transactionStore.entries()) {
              const result = await iterator(
                (await cloneValue(entryValue as V)) as V,
                entryKey,
                iterationNumber++
              );
              if (result !== undefined) {
                return result;
              }
            }
            return undefined;
          },
          clear: async () => {
            makeReadOnlyGuard();
            transactionStore.clear();
          },
        };

        const result = await runner(scope);
        if (mode === 'readwrite') {
          for (const existingKey of Array.from(committedStore.keys())) {
            if (!transactionStore.has(existingKey)) {
              committedStore.delete(existingKey);
            }
          }
          for (const [entryKey, entryValue] of transactionStore.entries()) {
            committedStore.set(entryKey, entryValue);
          }
        }
        return result;
      });
    }),
    'runTransaction',
    { transactionMode: mode }
  );

  return promise;
}

const memoryStorageWrapper: Driver = {
  _driver: DRIVER_NAME,
  _initStorage,
  _closeStorage,
  _support: true,
  _capabilities: {
    transactions: true,
    atomicBatch: false,
    dropInstance: true,
    persistent: false,
    storageBuckets: false,
  },
  iterate,
  getItem,
  getItems,
  setItem,
  setItems,
  removeItem,
  removeItems,
  clear,
  length,
  key,
  keys,
  runTransaction,
  dropInstance,
};

export default memoryStorageWrapper;
