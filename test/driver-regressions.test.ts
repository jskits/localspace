import { afterEach, describe, expect, it, vi } from 'vitest';
import localspace, {
  LocalSpace,
  serializer,
  type ReactNativeAsyncStorage,
} from '../src';
import { createReactNativeInstance } from '../src/react-native';
import { chunkArray } from '../src/utils/helpers';

const uniqueName = (prefix: string) =>
  `${prefix}-${Math.random().toString(36).slice(2)}`;

const createMemoryAsyncStorage = () => {
  const map = new Map<string, string>();
  let failRegistryOnce = false;
  let multiGetCalls = 0;
  let multiSetCalls = 0;
  let nextSetError: unknown = null;

  const adapter: ReactNativeAsyncStorage = {
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      if (nextSetError) {
        const err = nextSetError;
        nextSetError = null;
        throw err;
      }
      if (failRegistryOnce && key.startsWith('localspace:stores:')) {
        failRegistryOnce = false;
        throw new Error('transient registry write failure');
      }
      map.set(key, value);
    },
    removeItem: async (key) => {
      map.delete(key);
    },
    getAllKeys: async () => [...map.keys()],
    multiGet: async (keys) => {
      multiGetCalls += 1;
      return keys.map((k) => [k, map.get(k) ?? null]);
    },
    multiSet: async (entries) => {
      multiSetCalls += 1;
      for (const [k, v] of entries) {
        map.set(k, v);
      }
    },
    multiRemove: async (keys) => {
      for (const k of keys) {
        map.delete(k);
      }
    },
  };

  return {
    adapter,
    map,
    setFailRegistryOnce: () => {
      failRegistryOnce = true;
    },
    setNextSetError: (err: unknown) => {
      nextSetError = err;
    },
    getMultiCounts: () => ({ multiGetCalls, multiSetCalls }),
  };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('driver and serializer regressions', () => {
  describe('IndexedDB', () => {
    it('creates both object stores when two instances initialize the same database concurrently', async () => {
      const dbName = uniqueName('idb-concurrent-stores');
      const a = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbName,
        storeName: 'storeA',
      });
      const b = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbName,
        storeName: 'storeB',
      });

      await Promise.all([a.ready(), b.ready()]);
      await a.setItem('ka', 'va');
      await b.setItem('kb', 'vb');
      await expect(a.getItem('ka')).resolves.toBe('va');
      await expect(b.getItem('kb')).resolves.toBe('vb');

      await a.dropInstance({ name: dbName });
      await a.close();
      await b.close();
    });

    it('preserves the version requested by a queued initializer', async () => {
      const name = uniqueName('idb-queued-version');
      const options = { name, driver: localspace.INDEXEDDB };
      const a = new LocalSpace({ ...options, storeName: 'a', version: 2 });
      const b = new LocalSpace({ ...options, storeName: 'b', version: 11 });
      try {
        await Promise.all([a.ready(), b.ready()]);
        const databases = await indexedDB.databases();
        expect(databases.find((db) => db.name === name)?.version).toBe(11);
      } finally {
        await a.dropInstance({ name });
        await Promise.all([a.close(), b.close()]);
      }
    });

    it('drops both stores when schema changes race on one database', async () => {
      const name = uniqueName('idb-concurrent-drops');
      const options = { name, driver: localspace.INDEXEDDB };
      const a = new LocalSpace({ ...options, storeName: 'a' });
      const b = new LocalSpace({ ...options, storeName: 'b' });
      try {
        await a.setItem('data', 1);
        await b.setItem('data', 2);
        await Promise.all([a.dropInstance(), b.dropInstance()]);
        const stores = await new Promise<string[]>((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            resolve(Array.from(request.result.objectStoreNames));
            request.result.close();
          };
        });
        expect(stores).not.toContain('a');
        expect(stores).not.toContain('b');
      } finally {
        await a.dropInstance({ name });
        await Promise.all([a.close(), b.close()]);
      }
    });

    it('does not deadlock future instances when dropInstance({ name, storeName }) targets a DB with zero active instances', async () => {
      const dbA = uniqueName('idb-drop-caller');
      const dbB = uniqueName('idb-drop-target');

      const instB = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbB,
        storeName: 's1',
      });
      await instB.setItem('k', 'v');
      await instB.close();

      const instA = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbA,
        storeName: 'sA',
      });
      await instA.ready();
      await instA.dropInstance({ name: dbB, storeName: 's1' });

      const instB2 = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbB,
        storeName: 's2',
      });
      await expect(
        Promise.race([
          instB2.getItem('x'),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('dbReady deadlocked')), 1000)
          ),
        ])
      ).resolves.toBeNull();

      await instA.dropInstance({ name: dbA });
      await instB2.dropInstance({ name: dbB });
      await instA.close();
      await instB2.close();
    });

    it('recovers dbReady after a transient dropInstance open error instead of permanently poisoning the DB context', async () => {
      const dbName = uniqueName('idb-transient-drop-err');
      const inst = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbName,
        storeName: 's1',
      });
      await inst.setItem('keep', 'alive');

      const openError = new DOMException('transient open error', 'UnknownError');
      vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
        const req = {
          error: openError,
          result: null,
          onerror: null as ((event: Event) => void) | null,
          onupgradeneeded: null as (() => void) | null,
          onsuccess: null as (() => void) | null,
        };
        setTimeout(() => req.onerror?.(new Event('error')), 0);
        return req as unknown as IDBOpenDBRequest;
      });

      await expect(
        inst.dropInstance({ name: dbName, storeName: 's1' })
      ).rejects.toMatchObject({ code: 'OPERATION_FAILED' });

      // Subsequent operations must recover rather than staying permanently poisoned.
      await expect(inst.getItem('keep')).resolves.toBe('alive');
      await inst.dropInstance({ name: dbName });
      await inst.close();
    });

    it('reconnects cleanly after onversionchange upgrade and keeps onversionchange attached after store drop', async () => {
      const dbName = uniqueName('idb-versionchange');
      const inst = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbName,
        storeName: 's1',
      });
      await inst.setItem('k', 'v1');
      const currentVersion =
        (inst as unknown as { _dbInfo: { db: IDBDatabase } })._dbInfo.db
          .version;

      // Externally upgrade the DB to trigger onversionchange on inst's connection.
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(dbName, currentVersion + 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('external');
        };
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(req.error);
      });

      await expect(inst.getItem('k')).resolves.toBe('v1');

      // Dropping an unrelated store must leave onversionchange attached on the reopened DB.
      await inst.dropInstance({ name: dbName, storeName: 'external' });
      const reopenedDb = (
        inst as unknown as { _dbInfo: { db: IDBDatabase | null } }
      )._dbInfo.db;
      expect(typeof reopenedDb?.onversionchange).toBe('function');

      await inst.dropInstance({ name: dbName });
      await inst.close();
    });

    it('round-trips plain StorageValue objects containing __local_forage_encoded_blob without aborting', async () => {
      const dbName = uniqueName('idb-plain-encoded-blob-prop');
      const inst = new LocalSpace({
        driver: localspace.INDEXEDDB,
        name: dbName,
        storeName: 's1',
      });
      await inst.setItem('obj', { __local_forage_encoded_blob: true });
      await expect(inst.getItem('obj')).resolves.toEqual({
        __local_forage_encoded_blob: true,
      });

      await inst.dropInstance({ name: dbName });
      await inst.close();
    });
  });

  describe('localStorage and React Native AsyncStorage', () => {
    it('drops only the requested storeName when localStorage dropInstance({ storeName }) omits name', async () => {
      const name = uniqueName('ls-drop-storename');
      const storeA = new LocalSpace({
        driver: localspace.LOCALSTORAGE,
        name,
        storeName: 'storeA',
      });
      const storeB = new LocalSpace({
        driver: localspace.LOCALSTORAGE,
        name,
        storeName: 'storeB',
      });
      await storeA.setItem('keep', 'safe');
      await storeB.setItem('drop', 'trash');

      await storeA.dropInstance({ storeName: 'storeB' });

      await expect(storeA.getItem('keep')).resolves.toBe('safe');
      await expect(storeB.getItem('drop')).resolves.toBeNull();
      await storeA.dropInstance({ name });
      await storeA.close();
      await storeB.close();
    });

    it('preserves QUOTA_EXCEEDED and rolls back cleanly when localStorage setItems hits quota after shrinking an existing key', async () => {
      const name = uniqueName('ls-quota-rollback');
      const store = new LocalSpace({
        driver: localspace.LOCALSTORAGE,
        name,
        storeName: 's1',
      });
      await store.setItem('k1', 'x'.repeat(200));

      const origSetItem = Storage.prototype.setItem;
      const origRemoveItem = Storage.prototype.removeItem;
      const limit = 380;
      const currentChars = () => {
        let total = 0;
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i)!;
          if (k.startsWith(`${name}/`)) {
            total += (localStorage.getItem(k) ?? '').length;
          }
        }
        return total;
      };

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        val: string
      ) {
        if (key.startsWith(`${name}/`)) {
          const prevLen = (this.getItem(key) ?? '').length;
          if (currentChars() - prevLen + val.length > limit) {
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
          }
        }
        return origSetItem.call(this, key, val);
      });
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
        this: Storage,
        key: string
      ) {
        return origRemoveItem.call(this, key);
      });

      for (const originalK2 of [null, 'old']) {
        if (originalK2 !== null) await store.setItem('k2', originalK2);
        await expect(
          store.setItems([
            { key: 'k1', value: 's' },
            { key: 'k2', value: 'y'.repeat(250) },
            { key: 'k3', value: 'z'.repeat(200) },
          ])
        ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

        await expect(store.getItem('k1')).resolves.toBe('x'.repeat(200));
        await expect(store.getItem('k2')).resolves.toBe(originalK2);
        await expect(store.getItem('k3')).resolves.toBeNull();
      }

      vi.restoreAllMocks();
      await store.dropInstance({ name });
      await store.close();
    });

    it.each(['setItem', 'setItems'] as const)(
      'preserves native quota codes with non-string error fields in %s',
      async (operation) => {
        const { adapter } = createMemoryAsyncStorage();
        const failure = {
          code: 22,
          name: Object.create(null),
          message: Object.create(null),
        };
        adapter.setItem = adapter.multiSet = async () => {
          throw failure;
        };
        const store = await createReactNativeInstance(localspace, {
          name: uniqueName('rn-quota'),
          reactNativeAsyncStorage: adapter,
        });
        try {
          const write = operation === 'setItem'
            ? store.setItem('key', 1)
            : store.setItems([{ key: 'key', value: 1 }]);
          await expect(write).rejects.toMatchObject({
            code: 'QUOTA_EXCEEDED',
            message: 'Storage quota exceeded',
            details: { operation },
          });
        } finally {
          await store.close();
        }
      }
    );

    it('fixes RN dropInstance({ storeName }), failed store-registry retry, empty batch calls, and native quota error codes', async () => {
      const { adapter, setFailRegistryOnce, setNextSetError, getMultiCounts } =
        createMemoryAsyncStorage();
      const name = uniqueName('rn-regressions');

      const storeA = await createReactNativeInstance(localspace, {
        name,
        storeName: 'storeA',
        reactNativeAsyncStorage: adapter,
      });
      const storeB = await createReactNativeInstance(localspace, {
        name,
        storeName: 'storeB',
        reactNativeAsyncStorage: adapter,
      });
      const defaultStore = await createReactNativeInstance(localspace, {
        name,
        reactNativeAsyncStorage: adapter,
      });

      // Transient registry failure must not poison registeredStoreCache.
      setFailRegistryOnce();
      await storeA.setItem('u1', 'first');
      await storeA.setItem('u2', 'second');
      await expect(defaultStore.keys()).resolves.toEqual([]);

      // dropInstance({ storeName }) without name drops only storeB.
      await storeB.setItem('trash', 'yes');
      await storeA.dropInstance({ storeName: 'storeB' });
      await expect(storeA.getItem('u1')).resolves.toBe('first');
      await expect(storeB.getItem('trash')).resolves.toBeNull();

      // Empty batches do not invoke multiGet([]) or multiSet([]).
      const before = getMultiCounts();
      await expect(storeA.getItems([])).resolves.toEqual([]);
      await expect(storeA.setItems([])).resolves.toEqual([]);
      expect(getMultiCounts()).toEqual(before);

      // Android SQLITE_FULL / iOS disk-full errors map to QUOTA_EXCEEDED.
      setNextSetError(new Error('SQLITE_FULL: database or disk is full'));
      await expect(storeA.setItem('full', 'x')).rejects.toMatchObject({
        code: 'QUOTA_EXCEEDED',
      });

      await storeA.close();
      await storeB.close();
      await defaultStore.close();
    });
  });

  describe('Memory driver', () => {
    it('prevents prototype pollution and handles Object.prototype store names safely', async () => {
      const protoStore = new LocalSpace({
        driver: localspace.MEMORY,
        name: '__proto__',
        storeName: 'polluted',
      });
      await protoStore.setItem('a', 1);
      expect(
        Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')
      ).toBe(false);
      await protoStore.dropInstance();
      await protoStore.close();

      const toStringStore = new LocalSpace({
        driver: localspace.MEMORY,
        name: uniqueName('mem-proto-name'),
        storeName: 'toString',
      });
      await toStringStore.setItem('k', 'ok');
      await expect(toStringStore.getItem('k')).resolves.toBe('ok');
      await toStringStore.dropInstance();
      await toStringStore.close();
    });

    it('does not infinite-loop iterate() when a concurrent readwrite transaction commits', async () => {
      const name = uniqueName('mem-iterate-tx');
      const s1 = new LocalSpace({
        driver: localspace.MEMORY,
        name,
        storeName: 's',
      });
      const s2 = new LocalSpace({
        driver: localspace.MEMORY,
        name,
        storeName: 's',
      });
      await s1.setItems([
        { key: 'a', value: 1 },
        { key: 'b', value: 2 },
      ]);

      const seen: string[] = [];
      await Promise.race([
        s1.iterate(async (_v, k) => {
          seen.push(k);
          await s2.runTransaction('readwrite', async () => undefined);
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('memory iterate infinite loop')), 500)
        ),
      ]);

      expect(seen).toEqual(['a', 'b']);
      await s1.dropInstance();
      await s1.close();
      await s2.close();
    });

    it('drops only the current store when dropInstance({}) is called with empty options', async () => {
      const name = uniqueName('mem-drop-empty-obj');
      const s1 = new LocalSpace({
        driver: localspace.MEMORY,
        name,
        storeName: 's1',
      });
      const s2 = new LocalSpace({
        driver: localspace.MEMORY,
        name,
        storeName: 's2',
      });
      await s1.setItem('k', 'v1');
      await s2.setItem('k', 'v2');

      await s1.dropInstance({});

      await expect(s1.getItem('k')).resolves.toBeNull();
      await expect(s2.getItem('k')).resolves.toBe('v2');
      await s2.dropInstance();
      await s1.close();
      await s2.close();
    });
  });

  describe('Serializer and helpers', () => {
    it('round-trips Blobs with empty MIME type without corrupting content', async () => {
      const blob = new Blob(['hello']);
      expect(blob.type).toBe('');
      const encoded = await serializer.serialize(blob);
      const decoded = serializer.deserialize(encoded) as Blob;

      expect(decoded).toBeInstanceOf(Blob);
      expect(decoded.size).toBe(5);
      expect(decoded.type).toBe('');
      const decodedBytes = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.readAsArrayBuffer(decoded);
      });
      expect(new TextDecoder().decode(decodedBytes)).toBe('hello');
    });

    it('rejects non-plain objects inside nested-binary direct serialize() and handles edge base64 / chunkArray inputs', async () => {
      await expect(
        serializer.serialize({
          bin: new Uint8Array([1, 2]),
          when: new Date(),
        })
      ).rejects.toMatchObject({ code: 'SERIALIZATION_FAILED' });

      expect(() => serializer.stringToBuffer('=')).not.toThrow();
      expect(() => serializer.stringToBuffer('==')).not.toThrow();
      expect(serializer.stringToBuffer('').byteLength).toBe(0);
      expect(chunkArray([], 2)).toEqual([]);
      expect(chunkArray([1, 2, 3], Number.NaN)).toEqual([[1, 2, 3]]);
    });
  });
});
