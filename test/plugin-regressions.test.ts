import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import localspace, {
  LocalSpace,
  compressionPlugin,
  encryptionPlugin,
  ttlPlugin,
  type CompressionCodec,
  type LocalSpacePlugin,
} from '../src';
import { sizeLimitPlugin } from '../examples/size-limit-plugin';
import { broadcastNotificationPlugin } from '../examples/broadcast-notification-plugin';
import { getRawMemoryValue, setRawMemoryValue } from './utils/raw-memory';

const uniqueName = (prefix: string) =>
  `${prefix}-${Math.random().toString(36).slice(2)}`;

const KEY = '0123456789abcdef0123456789abcdef';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('plugin and example regressions', () => {
  describe('Encryption plugin', () => {
    it('copies raw ArrayBuffer key material so wiping the caller buffer does not encrypt with all-zeroes', async () => {
      const rawKey = new Uint8Array(32);
      for (let i = 0; i < 32; i++) rawKey[i] = i + 1;
      const name = uniqueName('enc-copy-key');
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        name,
        storeName: 'sec',
        plugins: [encryptionPlugin({ key: rawKey.buffer })],
      });
      await store.ready();

      // Caller wipes its own key buffer after ready().
      rawKey.fill(0);

      await store.setItem('secret', 'top-secret');
      await expect(store.getItem('secret')).resolves.toBe('top-secret');

      // An instance using an all-zero key must NOT decrypt the value.
      const zeroStore = new LocalSpace({
        driver: localspace.MEMORY,
        name,
        storeName: 'sec',
        plugins: [encryptionPlugin({ key: new ArrayBuffer(32) })],
      });
      await expect(zeroStore.getItem('secret')).rejects.toMatchObject({
        code: 'OPERATION_FAILED',
      });

      await store.dropInstance();
      await store.close();
      await zeroStore.close();
    });

    it('snapshots algorithm/keyDerivation options and rejects caller-supplied algorithm.iv and empty PBKDF2 salt', async () => {
      expect(() =>
        encryptionPlugin({
          key: KEY,
          algorithm: { name: 'AES-GCM', iv: new Uint8Array(12) } as never,
        })
      ).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));

      expect(() =>
        encryptionPlugin({
          keyDerivation: { passphrase: 'pw', salt: '' },
        })
      ).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));

      const mutableAlgorithm = { name: 'AES-GCM' as const, tagLength: 128 };
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        name: uniqueName('enc-snapshot-algo'),
        plugins: [encryptionPlugin({ key: KEY, algorithm: mutableAlgorithm })],
      });
      // Mutating caller object after construction must have no effect.
      mutableAlgorithm.tagLength = 32;
      await store.setItem('k', 'value');
      await expect(store.getItem('k')).resolves.toBe('value');
      await store.close();
    });

    it('recovers after a transient subtle.importKey failure instead of caching the rejection permanently', async () => {
      const realSubtle = webcrypto.subtle;
      let attempts = 0;
      const flakySubtle = new Proxy(realSubtle, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop === 'importKey') {
            return async (...args: Parameters<typeof realSubtle.importKey>) => {
              attempts += 1;
              if (attempts === 1) {
                throw new Error('transient subtle failure');
              }
              return target.importKey(...args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const store = new LocalSpace({
        driver: localspace.MEMORY,
        name: uniqueName('enc-retry-key'),
        plugins: [encryptionPlugin({ key: KEY, subtle: flakySubtle })],
      });
      await expect(store.setItem('k', 'v')).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
      await expect(store.setItem('k', 'v')).resolves.toBe('v');
      await expect(store.getItem('k')).resolves.toBe('v');
      expect(attempts).toBe(2);
      await store.close();
    });

    it('rejects unbound ciphertexts under bindStorageKey: "strict"', async () => {
      const sourceConfig = { name: uniqueName('enc-src'), storeName: 'prefs' };
      const targetConfig = { name: uniqueName('enc-dst'), storeName: 'auth' };
      const unbound = new LocalSpace({
        driver: localspace.MEMORY,
        ...sourceConfig,
        plugins: [encryptionPlugin({ key: KEY })],
      });
      const strictBound = new LocalSpace({
        driver: localspace.MEMORY,
        ...targetConfig,
        plugins: [encryptionPlugin({ key: KEY, bindStorageKey: 'strict' })],
      });

      await unbound.setItem('darkMode', true);
      const rawCiphertext = await getRawMemoryValue(sourceConfig, 'darkMode');
      await setRawMemoryValue(targetConfig, 'isAdmin', rawCiphertext);

      await expect(strictBound.getItem('isAdmin')).rejects.toMatchObject({
        code: 'OPERATION_FAILED',
      });

      await strictBound.setItem('isAdmin', false);
      await expect(strictBound.getItem('isAdmin')).resolves.toBe(false);

      await unbound.dropInstance();
      await strictBound.dropInstance();
      await unbound.close();
      await strictBound.close();
    });
  });

  describe('TTL plugin', () => {
    it('does not busy-loop when cleanupInterval is Infinity or exceeds 32-bit timer max', async () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      const infStore = new LocalSpace({
        driver: localspace.MEMORY,
        name: uniqueName('ttl-inf'),
        plugins: [ttlPlugin({ defaultTTL: 60_000, cleanupInterval: Infinity })],
      });
      await infStore.setItem('a', 1);
      expect(setIntervalSpy).not.toHaveBeenCalled();
      await infStore.close();

      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      const longStore = new LocalSpace({
        driver: localspace.MEMORY,
        name: uniqueName('ttl-30d'),
        plugins: [
          ttlPlugin({ defaultTTL: thirtyDays, cleanupInterval: thirtyDays }),
        ],
      });
      await longStore.setItem('a', 1);
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(setTimeoutSpy).toHaveBeenCalledWith(
        expect.any(Function),
        2_147_483_647
      );
      await longStore.close();
    });

    it('fires onExpire once for duplicate expired keys in getItems and keeps concurrently refreshed values', async () => {
      const onExpire = vi.fn();
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        name: uniqueName('ttl-dup-batch'),
        plugins: [ttlPlugin({ defaultTTL: 10, onExpire })],
      });
      await store.setItem('k', 'old');
      await new Promise((resolve) => setTimeout(resolve, 25));

      await expect(store.getItems(['k', 'k'])).resolves.toEqual([
        { key: 'k', value: null },
        { key: 'k', value: null },
      ]);
      expect(onExpire).toHaveBeenCalledTimes(1);
      await store.close();

      // Simulate chunked/async getItems reading an expired entry then a fresh entry for the same key.
      const onExpire2 = vi.fn();
      const name2 = uniqueName('ttl-dup-refresh');
      let reads = 0;
      let store2!: LocalSpace;
      const raceDriver = {
        _driver: uniqueName('ttl-dup-driver'),
        _support: true,
        _initStorage: async () => undefined,
        _store: new Map<string, unknown>(),
        getItem: async function <T>(key: string) {
          return (this._store.get(key) ?? null) as T | null;
        },
        getItems: async function <T>(keys: string[]) {
          const out = [];
          for (const key of keys) {
            reads += 1;
            if (reads === 2) {
              await store2.setItem(key, 'FRESH');
            }
            out.push({ key, value: (this._store.get(key) ?? null) as T | null });
          }
          return out;
        },
        setItem: async function <T>(key: string, value: T) {
          this._store.set(key, value);
          return value;
        },
        removeItem: async function (key: string) {
          this._store.delete(key);
        },
        clear: async function () {
          this._store.clear();
        },
        length: async function () {
          return this._store.size;
        },
        key: async function (idx: number) {
          return [...this._store.keys()][idx] ?? null;
        },
        keys: async function () {
          return [...this._store.keys()];
        },
        iterate: async function () {
          return undefined;
        },
      };
      store2 = new LocalSpace({
        name: name2,
        driver: raceDriver._driver,
        drivers: [raceDriver],
        plugins: [ttlPlugin({ defaultTTL: 10, onExpire: onExpire2 })],
      });
      await store2.setItem('k', 'OLD');
      await new Promise((resolve) => setTimeout(resolve, 25));

      const res = await store2.getItems(['k', 'k']);
      expect(res).toEqual([
        { key: 'k', value: null },
        { key: 'k', value: 'FRESH' },
      ]);
      await expect(store2.getItem('k')).resolves.toBe('FRESH');
      expect(onExpire2).not.toHaveBeenCalled();
      await store2.close();
    });

    it('handles transactional TTL expiry cleanly with prefix plugins, readonly transactions, and aborted transactions', async () => {
      const beforeRemoveCalls: string[] = [];
      const onExpire = vi.fn();
      const prefixPlugin: LocalSpacePlugin = {
        name: 'tx-prefix',
        beforeSet: (_k, v) => v,
        beforeGet: (k) => `ns:${k}`,
        beforeRemove: (k) => {
          beforeRemoveCalls.push(k);
          return `ns:${k}`;
        },
      };
      const config = { name: uniqueName('ttl-tx-prefix'), storeName: 's' };
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        ...config,
        plugins: [ttlPlugin({ defaultTTL: 10, onExpire }), prefixPlugin],
      });

      await store.setItem('ns:item', 'secret');
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Readonly transaction must not invoke beforeRemove or onExpire.
      await expect(
        store.runTransaction('readonly', (tx) => tx.get('item'))
      ).resolves.toBeNull();
      expect(beforeRemoveCalls).toEqual([]);
      expect(onExpire).not.toHaveBeenCalled();

      // Aborted readwrite transaction must not invoke onExpire.
      await expect(
        store.runTransaction('readwrite', async (tx) => {
          await expect(tx.get('item')).resolves.toBeNull();
          throw new Error('abort tx');
        })
      ).rejects.toThrow('abort tx');
      expect(onExpire).not.toHaveBeenCalled();
      expect(await getRawMemoryValue(config, 'ns:item')).not.toBeNull();

      // Committed readwrite transaction deletes raw 'ns:item' once without double-prefixing.
      await store.runTransaction('readwrite', async (tx) => {
        await expect(tx.get('item')).resolves.toBeNull();
      });
      expect(beforeRemoveCalls).toEqual([]);
      expect(onExpire).toHaveBeenCalledTimes(1);
      expect(await getRawMemoryValue(config, 'ns:item')).toBeNull();

      await store.close();
    });

    it('continues sweeping valid encrypted expired entries during background cleanup even if one unencrypted entry exists', async () => {
      const config = { name: uniqueName('ttl-enc-sweep'), storeName: 's' };
      const onExpire = vi.fn();
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        ...config,
        plugins: [
          ttlPlugin({ defaultTTL: 10, cleanupInterval: 15, onExpire }),
          encryptionPlugin({ key: KEY }),
        ],
      });

      await store.setItem('exp1', 'val1');
      await setRawMemoryValue(config, 'rogue', 'plaintext');
      await new Promise((resolve) => setTimeout(resolve, 50));

      // User-facing keys() still fails closed on the rogue plaintext entry.
      await expect(store.keys()).rejects.toMatchObject({
        code: 'DESERIALIZATION_FAILED',
      });
      // Background sweep still cleaned up the expired encrypted key.
      expect(onExpire).toHaveBeenCalledWith('exp1', 'val1');
      expect(await getRawMemoryValue(config, 'exp1')).toBeNull();

      await store.dropInstance();
      await store.close();
    });
  });

  describe('Compression plugin', () => {
    it('rejects non-canonical base64 payloads with non-zero trailing padding bits', async () => {
      const config = { name: uniqueName('comp-canonical-b64'), storeName: 's' };
      const codec: CompressionCodec = {
        compress: () => new Uint8Array([0]),
        decompress: () => new TextEncoder().encode('"hello"'),
      };
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        ...config,
        plugins: [
          compressionPlugin({ threshold: 1, codec, algorithm: 'test' }),
        ],
      });

      await setRawMemoryValue(config, 'bad', {
        __localspace__: {
          namespace: 'localspace.plugin',
          kind: 'compression',
          version: 1,
        },
        payload: {
          algorithm: 'test',
          originalSize: 7,
          data: 'AB==', // non-canonical padding bits (canonical for [0] is 'AA==')
        },
      });

      await expect(store.getItem('bad')).rejects.toMatchObject({
        code: 'DESERIALIZATION_FAILED',
      });
      await store.dropInstance();
      await store.close();
    });
  });

  describe('Examples', () => {
    it('sizeLimitPlugin works inside runTransaction()', async () => {
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        name: uniqueName('size-limit-tx'),
        plugins: [sizeLimitPlugin({ maxBytes: 100 })],
      });

      await store.runTransaction('readwrite', async (tx) => {
        await tx.set('a', 'hello');
      });
      await expect(store.getItem('a')).resolves.toBe('hello');
      await store.close();
    });

    it('broadcastNotificationPlugin buffers transaction notifications until commit and scopes dropInstance', async () => {
      class MockChannel {
        static instances: MockChannel[] = [];
        onmessage: ((event: MessageEvent) => void) | null = null;
        readonly messages: unknown[] = [];
        closed = false;
        constructor(readonly name: string) {
          MockChannel.instances.push(this);
        }
        postMessage(msg: unknown) {
          this.messages.push(msg);
        }
        close() {
          this.closed = true;
        }
      }
      vi.stubGlobal('BroadcastChannel', MockChannel);

      const name = uniqueName('broadcast-tx-scope');
      const store = new LocalSpace({
        driver: localspace.MEMORY,
        name,
        storeName: 's1',
        plugins: [broadcastNotificationPlugin()],
      });
      await store.ready();

      // Aborted transaction must not broadcast phantom notifications.
      await expect(
        store.runTransaction('readwrite', async (tx) => {
          await tx.set('rolled-back', 'x');
          throw new Error('rollback');
        })
      ).rejects.toThrow('rollback');
      expect(MockChannel.instances[0].messages).toEqual([]);

      // Committed transaction broadcasts after commit.
      await store.runTransaction('readwrite', async (tx) => {
        await tx.set('committed', 'y');
      });
      expect(MockChannel.instances[0].messages).toHaveLength(1);

      // Unrelated dropInstance must not broadcast on this channel.
      await store.dropInstance({ name: uniqueName('other'), storeName: 'other' });
      expect(MockChannel.instances[0].messages).toHaveLength(1);

      // setDriver rotates default channel.
      await store.setDriver(localspace.LOCALSTORAGE);
      await store.setItem('ls-key', 'z');
      expect(MockChannel.instances.length).toBe(2);
      expect(MockChannel.instances[0].closed).toBe(true);
      expect(MockChannel.instances[1].messages).toHaveLength(1);

      await store.dropInstance({ name });
      await store.close();
    });
  });
});
