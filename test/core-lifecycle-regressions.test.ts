import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import localspace, {
  LocalSpace,
  LocalSpaceError,
  encryptionPlugin,
  registerDriver,
  ttlPlugin,
  type Driver,
  type LocalSpaceConfig,
  type LocalSpacePlugin,
  type StorageValue,
} from '../src';
import { describeError, toLocalSpaceError } from '../src/errors';

const uniqueName = (prefix: string) =>
  `${prefix}-${Math.random().toString(36).slice(2)}`;

const createMemoryLikeDriver = (
  name: string,
  overrides: Partial<Driver> = {}
): Driver => {
  const store = new Map<string, unknown>();
  return {
    _driver: name,
    _support: true,
    _initStorage: async () => undefined,
    getItem: async <T>(key: string) =>
      (store.has(key) ? store.get(key) : null) as T | null,
    setItem: async <T>(key: string, value: T) => {
      store.set(key, value);
      return value;
    },
    removeItem: async (key: string) => {
      store.delete(key);
    },
    clear: async () => {
      store.clear();
    },
    length: async () => store.size,
    key: async (index: number) => [...store.keys()][index] ?? null,
    keys: async () => [...store.keys()],
    iterate: async <T, U>(
      iterator: (value: T, key: string, iterationNumber: number) => U
    ) => {
      let i = 1;
      for (const [k, v] of store.entries()) {
        const res = await iterator(v as T, k, i++);
        if (res !== undefined) return res;
      }
      return undefined;
    },
    ...overrides,
  };
};

describe('core lifecycle, proxy, and registry regressions', () => {
  it('allows calling config(), supports(), and use() on lifecycle proxy in onInit/onDestroy', async () => {
    const observedNames: Array<string | undefined> = [];
    const observedSupports: boolean[] = [];
    const plugin: LocalSpacePlugin = {
      name: 'lifecycle-private-field-reader',
      onInit(context) {
        observedNames.push(context.instance.config('name'));
        observedSupports.push(
          context.instance.supports(context.instance.MEMORY)
        );
        expect(() =>
          context.instance.use({ name: 'late-plugin' })
        ).toThrowError(expect.objectContaining({ code: 'CONFIG_LOCKED' }));
      },
      onDestroy(context) {
        observedNames.push(context.instance.config('name'));
        observedSupports.push(
          context.instance.supports(context.instance.MEMORY)
        );
      },
    };

    const name = uniqueName('lifecycle-proxy');
    const instance = new LocalSpace({
      name,
      driver: localspace.MEMORY,
      plugins: [plugin],
    });
    await instance.setItem('k', 'v');
    await instance.close();

    expect(observedNames).toEqual([name, name]);
    expect(observedSupports).toEqual([true, true]);
  });

  it('falls back cleanly when a construction-scoped driver _support() fails without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const failingDriver = createMemoryLikeDriver(uniqueName('bad-support'), {
        _support: async () => {
          throw new Error('support probe failed');
        },
      });
      const instance = new LocalSpace({
        name: uniqueName('fallback-after-bad-support'),
        driver: [failingDriver._driver, localspace.MEMORY],
        drivers: [failingDriver],
      });

      await instance.ready();
      expect(instance.driver()).toBe(localspace.MEMORY);
      await instance.setItem('a', 1);
      await expect(instance.getItem('a')).resolves.toBe(1);
      await instance.close();

      // Sync-throwing _support() followed by invalid driver must not leak unhandledRejection.
      const syncFailDriver = createMemoryLikeDriver(
        uniqueName('sync-bad-support'),
        {
          _support: () => {
            throw new Error('sync support failed');
          },
        }
      );
      expect(
        () =>
          new LocalSpace({
            drivers: [syncFailDriver, { _driver: 'invalid' } as unknown as Driver],
          })
      ).toThrowError(expect.objectContaining({ code: 'DRIVER_COMPLIANCE' }));

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('publishes the first manual selection before admitting ready and writes', async () => {
    const driver = createMemoryLikeDriver(uniqueName('first-manual'), {
      _support: async () => true,
      _initStorage: vi.fn(async () => undefined),
    });
    const instance = new LocalSpace({
      driver: localspace.MEMORY,
      drivers: [driver],
    });
    const selecting = instance.setDriver(driver._driver);
    const ready = instance.ready().then(() => instance.capabilities());
    const write = instance.setItem('first', 42);
    await Promise.all([selecting, ready, write]);
    expect(instance.driver()).toBe(driver._driver);
    expect(driver._initStorage).toHaveBeenCalledOnce();
    await expect(instance.getItem('first')).resolves.toBe(42);
    await instance.close();
  });

  it('keeps the initial selection when a switch is refused during a read', async () => {
    const instance = new LocalSpace({ driver: localspace.MEMORY });
    const read = instance.getItem('missing');
    await expect(instance.setDriver(instance.INDEXEDDB)).rejects.toMatchObject({
      details: { reason: 'active-operations' },
    });
    await expect(read).resolves.toBeNull();
    expect(instance.driver()).toBe(instance.MEMORY);
    await expect(instance.setItem('later', 1)).resolves.toBe(1);
    await instance.close();
  });

  it('keeps an explicitly selected driver before its first initialization', async () => {
    const instance = new LocalSpace();
    await instance.setDriver(instance.MEMORY);
    await expect(instance.setDriver('not-installed')).rejects.toMatchObject({
      code: 'DRIVER_UNAVAILABLE',
    });
    await instance.ready();
    expect(instance.driver()).toBe(instance.MEMORY);
    await instance.close();
  });

  it('serializes 3+ concurrent setDriver() transitions without overlapping _closeStorage()', async () => {
    let activeCloses = 0;
    let maxConcurrentCloses = 0;
    let closeCalls = 0;
    const oldDriver = createMemoryLikeDriver(uniqueName('concurrent-old'), {
      _closeStorage: async () => {
        activeCloses += 1;
        closeCalls += 1;
        maxConcurrentCloses = Math.max(maxConcurrentCloses, activeCloses);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeCloses -= 1;
        if (closeCalls === 1) {
          throw new Error('transient close failure');
        }
      },
    });
    const d2 = createMemoryLikeDriver(uniqueName('concurrent-d2'));
    const d3 = createMemoryLikeDriver(uniqueName('concurrent-d3'));

    const instance = new LocalSpace({
      name: uniqueName('concurrent-setdriver'),
      driver: oldDriver._driver,
      drivers: [oldDriver, d2, d3],
    });
    await instance.ready();

    const results = await Promise.allSettled([
      instance.setDriver(d2._driver),
      instance.setDriver(d2._driver),
      instance.setDriver(d3._driver),
    ]);

    expect(maxConcurrentCloses).toBe(1);
    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('fulfilled');
    expect(results[2].status).toBe('fulfilled');
    await instance.ready();
    expect(instance.driver()).toBe(d3._driver);
    await instance.close();
  });

  it('keeps the active driver usable when setDriver() fails with zero supported drivers', async () => {
    const instance = new LocalSpace({
      name: uniqueName('failed-setdriver-keep-active'),
      driver: localspace.MEMORY,
    });
    await instance.ready();
    await instance.setItem('alive', true);

    await expect(
      instance.setDriver('does-not-exist')
    ).rejects.toMatchObject({ code: 'DRIVER_UNAVAILABLE' });

    expect(instance.driver()).toBe(localspace.MEMORY);
    await expect(instance.getItem('alive')).resolves.toBe(true);
    await instance.close();
  });

  it.each(['close', 'setDriver'] as const)(
    'rejects %s from an awaited TTL sweep hook without blocking cleanup',
    async (operation) => {
      let failure: unknown;
      const instance = new LocalSpace({
        name: uniqueName('ttl-reentry'),
        driver: localspace.MEMORY,
        plugins: [
          ttlPlugin({ defaultTTL: 1_000, cleanupInterval: 10 }),
          {
            name: 'reentrant-sweep',
            async beforeKeys(context) {
              await Promise.resolve();
              try {
                if (operation === 'close') await context.instance.close();
                else await context.instance.setDriver(localspace.MEMORY);
              } catch (error) {
                failure = error;
              }
            },
          },
        ],
      });
      await instance.setItem('seed', 'ok');
      await vi.waitFor(() =>
        expect(failure).toMatchObject({
          code: 'OPERATION_FAILED',
          details: { operation, reason: 'active-operations' },
        })
      );
      await instance.close();
    }
  );

  it('allows an external close while a sweep hook awaits its rejection', async () => {
    let report!: (error: unknown) => void;
    const failure = new Promise<unknown>((resolve) => {
      report = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const instance = new LocalSpace({
      name: uniqueName('ttl-external-close'),
      driver: localspace.MEMORY,
      plugins: [
        ttlPlugin({ defaultTTL: 1_000, cleanupInterval: 10 }),
        {
          name: 'reselect',
          async beforeKeys(context) {
            await context.instance.setDriver(localspace.MEMORY).catch(report);
            await gate;
          },
        },
      ],
    });
    await instance.setItem('seed', 'ok');
    expect(await failure).toMatchObject({ code: 'OPERATION_FAILED' });
    const closing = instance.close();
    release();
    await expect(closing).resolves.toBeUndefined();
  });

  it('guards async visibility hooks on renamed sweep entries', async () => {
    let report!: (error: unknown) => void;
    const failure = new Promise<unknown>((resolve) => {
      report = resolve;
    });
    const instance = new LocalSpace({
      name: uniqueName('ttl-sweep-rename'),
      driver: localspace.MEMORY,
      plugins: [
        ttlPlugin({ defaultTTL: 1_000, cleanupInterval: 10 }),
        {
          name: 'rename-during-sweep',
          afterGetItems: (entries) =>
            entries.map(({ key, value }) => ({ key: 'ns:' + key, value })),
          async isValueVisible(key, _value, context) {
            if (key === 'ns:seed') {
              await Promise.resolve();
              await context.instance.close().catch(report);
            }
            return true;
          },
        },
      ],
    });
    await instance.setItem('seed', 'ok');
    expect(await failure).toMatchObject({
      code: 'OPERATION_FAILED',
      details: { reason: 'active-operations' },
    });
    await instance.close();
  });

  it('pauses TTL background sweep during setDriver() instead of rejecting with active-operations', async () => {
    let releaseRead!: () => void;
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const slowDriver = createMemoryLikeDriver(uniqueName('ttl-setdriver-slow'), {
      iterate: async () => {
        markReadStarted();
        await readGate;
        return undefined;
      },
    });
    const instance = new LocalSpace({
      name: uniqueName('ttl-setdriver-race'),
      driver: slowDriver._driver,
      drivers: [slowDriver],
      plugins: [ttlPlugin({ defaultTTL: 1_000, cleanupInterval: 10 })],
    });
    await instance.setItem('seed', 'ok');
    await readStarted;

    const switchPromise = instance.setDriver(localspace.MEMORY);
    releaseRead();
    await expect(switchPromise).resolves.toBeUndefined();
    await instance.ready();
    expect(instance.driver()).toBe(localspace.MEMORY);
    await instance.close();
  });

  it('rejects reentrancy instead of deadlocking when plugin.onError calls instance methods during init/destroy', async () => {
    const initErrorCalls: unknown[] = [];
    const initPlugin: LocalSpacePlugin = {
      name: 'reentrant-init-onerror',
      onInit: () => {
        throw new Error('init boom');
      },
      onError: async (_error, info) => {
        try {
          await info.context.instance.getItem('k');
        } catch (err) {
          initErrorCalls.push(err);
        }
      },
    };
    const store1 = new LocalSpace({
      name: uniqueName('onerror-init-deadlock'),
      driver: localspace.MEMORY,
      plugins: [initPlugin],
    });
    await expect(
      Promise.race([
        store1.getItem('k'),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('deadlock on init onError')), 500)
        ),
      ])
    ).rejects.toThrow('init boom');
    expect(initErrorCalls[0]).toMatchObject({
      code: 'OPERATION_FAILED',
      details: { reason: 'lifecycle-reentrancy' },
    });
    await store1.close();

    const destroyErrorCalls: unknown[] = [];
    const destroyPlugin: LocalSpacePlugin = {
      name: 'reentrant-destroy-onerror',
      onDestroy: () => {
        throw new Error('destroy boom');
      },
      onError: async (_error, info) => {
        try {
          await info.context.instance.close();
        } catch (err) {
          destroyErrorCalls.push(err);
        }
      },
    };
    const store2 = new LocalSpace({
      name: uniqueName('onerror-destroy-deadlock'),
      driver: localspace.MEMORY,
      pluginErrorPolicy: 'strict',
      plugins: [destroyPlugin],
    });
    await store2.setItem('a', 1);
    await expect(
      Promise.race([
        store2.close(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('deadlock on destroy onError')), 500)
        ),
      ])
    ).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
    expect(destroyErrorCalls[0]).toMatchObject({
      code: 'OPERATION_FAILED',
      details: { reason: 'lifecycle-reentrancy' },
    });
  });

  it('pauses a TTL timer first initialized during a failed retry', async () => {
    vi.useFakeTimers();
    const first = vi.fn().mockRejectedValueOnce(new Error('first pass'));
    const last = vi.fn().mockRejectedValueOnce(new Error('second pass'));
    const onExpire = vi.fn();
    const instance = new LocalSpace({
      name: uniqueName('retry-sweep'),
      driver: localspace.MEMORY,
      plugins: [
        { name: 'early', priority: 20, onInit: first, onError() {} },
        ttlPlugin({ defaultTTL: 1, cleanupInterval: 10, onExpire }),
        { name: 'late', priority: 1, onInit: last, onError() {} },
      ],
    });
    try {
      await expect(instance.keys()).rejects.toThrow('first pass');
      await expect(instance.keys()).rejects.toThrow('second pass');
      await vi.advanceTimersByTimeAsync(30);
      expect(last).toHaveBeenCalledOnce();
      await instance.setItem('expired', 1);
      await vi.advanceTimersByTimeAsync(30);
      expect(onExpire).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await instance.close();
    }
  });

  it('pauses earlier TTL background timer when a lower-priority plugin fails onInit', async () => {
    const initAttempts = vi.fn();
    const broken: LocalSpacePlugin = {
      name: 'broken-lower-priority',
      priority: 1,
      onInit() {
        initAttempts();
        throw new Error('broken init');
      },
    };
    const store = new LocalSpace({
      name: uniqueName('ttl-init-fail-leak'),
      driver: localspace.MEMORY,
      pluginInitPolicy: 'fail',
      plugins: [ttlPlugin({ defaultTTL: 100, cleanupInterval: 10 }), broken],
    });

    await expect(store.setItem('k', 'v')).rejects.toThrow('broken init');
    expect(initAttempts).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(initAttempts).toHaveBeenCalledTimes(1);
    await store.close();
  });

  it('restores the healthy driver when overlapping overwrite registrations both fail', async () => {
    const driverName = uniqueName('overwrite-race');
    const healthy = createMemoryLikeDriver(driverName, { _support: true });
    await registerDriver(healthy);

    const badFast = createMemoryLikeDriver(driverName, {
      _support: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error('fast fail');
      },
    });
    const badSlow = createMemoryLikeDriver(driverName, {
      _support: async () => {
        await new Promise((resolve) => setTimeout(resolve, 35));
        throw new Error('slow fail');
      },
    });

    const settled = await Promise.allSettled([
      registerDriver(badFast, { overwrite: true }),
      registerDriver(badSlow, { overwrite: true }),
    ]);
    expect(settled.every((r) => r.status === 'rejected')).toBe(true);

    const instance = new LocalSpace({ driver: driverName });
    expect(instance.supports(driverName)).toBe(true);
    await expect(instance.ready()).resolves.toBeUndefined();
    await instance.close();
  });

  it('prevents self-delegating custom drivers from double-running plugins and isolates config.bucket & _capabilities()', async () => {
    let capabilityCloseError: unknown;
    const driverName = uniqueName('self-delegating');
    const base = createMemoryLikeDriver(driverName);
    const customDriver: Driver = {
      ...base,
      _initStorage: async function (config: LocalSpaceConfig) {
        if (config.bucket) {
          config.bucket.name = 'mutated-by-driver';
        }
        await base._initStorage.call(this, config);
      },
      _capabilities: function () {
        this.close().catch((err) => {
          capabilityCloseError = err;
        });
        return { persistent: false };
      },
      getItems: async function <T>(keys: string[]) {
        const results = [];
        for (const k of keys) {
          results.push({ key: k, value: await this.getItem<T>(k) });
        }
        return results;
      },
    };

    const instance = new LocalSpace({
      name: uniqueName('self-delegating-store'),
      bucket: { name: 'original-bucket' },
      driver: driverName,
      drivers: [customDriver],
      plugins: [encryptionPlugin({ key: '0123456789abcdef0123456789abcdef' })],
    });
    await instance.ready();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(instance.config('bucket')?.name).toBe('original-bucket');
    expect(capabilityCloseError).toMatchObject({
      code: 'OPERATION_FAILED',
      details: { reason: 'lifecycle-reentrancy' },
    });

    await instance.setItem('secret', 'hello');
    await expect(instance.getItems(['secret'])).resolves.toEqual([
      { key: 'secret', value: 'hello' },
    ]);
    await instance.close();
  });

  it('accepts cross-realm plain object plugins, drivers, and capabilities', async () => {
    const crossRealmPlugin = vm.runInNewContext(`({
      name: 'vm-plugin',
      beforeSet: (_key, value) => value,
    })`) as LocalSpacePlugin;
    const crossRealmCaps = vm.runInNewContext(
      `({ persistent: false })`
    ) as Driver['_capabilities'];
    const driverName = uniqueName('vm-driver');
    const base = createMemoryLikeDriver(driverName);
    const crossRealmDriver = vm.runInNewContext(
      `(base, caps) => ({ ...base, _capabilities: caps })`
    )(base, crossRealmCaps) as Driver;

    const instance = new LocalSpace({
      name: uniqueName('vm-store'),
      driver: driverName,
      drivers: [crossRealmDriver],
      plugins: [crossRealmPlugin],
    });
    await instance.ready();
    await expect(instance.setItem('k', 'v')).resolves.toBe('v');
    await expect(instance.getItem('k')).resolves.toBe('v');
    await instance.close();
  });

  it('rejects Array subclasses and non-index numeric array properties in StorageValue', async () => {
    const instance = new LocalSpace({
      name: uniqueName('array-validation'),
      driver: localspace.MEMORY,
    });
    await instance.ready();

    class MyArray extends Array<number> {}
    const sub = new MyArray(1, 2, 3);
    await expect(
      instance.setItem('sub', sub as unknown as StorageValue)
    ).rejects.toMatchObject({ code: 'SERIALIZATION_FAILED' });

    const arr: unknown[] = [1, 2];
    (arr as unknown as Record<string, unknown>)['4294967295'] = new Date();
    await expect(
      instance.setItem('huge-index', arr as unknown as StorageValue)
    ).rejects.toMatchObject({ code: 'SERIALIZATION_FAILED' });

    await instance.close();
  });

  it.each(['getItems', 'keys', 'length', 'key'] as const)(
    'tracks TTL visibility by key when a plugin reorders %s results',
    async (operation) => {
      const instance = new LocalSpace({
        name: uniqueName('ttl-reorder'),
        driver: localspace.MEMORY,
        plugins: [
          ttlPlugin({ keyTTL: { a: 1 } }),
          {
            name: 'reverse',
            afterGetItems: (entries) =>
              entries
                .slice()
                .reverse()
                .map(({ key, value }) => ({ key, value: value ?? 'fallback' })),
          },
        ],
      });
      await instance.setItem('a', 1);
      await instance.setItem('b', 2);
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (operation === 'getItems') {
        expect(await instance.getItems(['a', 'b'])).toEqual([
          { key: 'b', value: 2 },
          { key: 'a', value: null },
        ]);
      } else if (operation === 'keys') {
        expect(await instance.keys()).toEqual(['b']);
      } else if (operation === 'length') {
        expect(await instance.length()).toBe(1);
      } else {
        expect(await instance.key(0)).toBe('b');
      }
      await instance.close();
    }
  );

  it('does not resurrect hidden expired values when logical afterGetItems renames keys', async () => {
    const prefixPlugin: LocalSpacePlugin = {
      name: 'key-renamer',
      beforeSet: (key, value) => value,
      beforeGet: (key) => `ns:${key}`,
      beforeGetItems: (keys) => keys.map((k) => `ns:${k}`),
      afterGetItems: (entries) =>
        entries.map(({ key, value }) => ({
          key: key.startsWith('ns:') ? key.slice(3) : key,
          value: value ?? 'FALLBACK',
        })),
    };
    const instance = new LocalSpace({
      name: uniqueName('hidden-rename'),
      driver: localspace.MEMORY,
      plugins: [ttlPlugin({ defaultTTL: 1 }), prefixPlugin],
    });
    await instance.setItem('ns:a', 'secret');
    await new Promise((resolve) => setTimeout(resolve, 15));

    await expect(instance.getItems(['a'])).resolves.toEqual([
      { key: 'a', value: null },
    ]);
    await instance.close();
  });

  it('returns false from supports(REACTNATIVEASYNCSTORAGE) when the driver is not registered and handles null-prototype errors', () => {
    const adapter = {
      getItem: async () => null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
      getAllKeys: async () => [],
    };
    const instance = new LocalSpace({ reactNativeAsyncStorage: adapter });
    expect(instance.supports(instance.REACTNATIVEASYNCSTORAGE)).toBe(false);

    const nullProto = Object.create(null);
    expect(describeError(nullProto)).toEqual({
      name: 'Error',
      message: '[object Object]',
    });
    const wrapped = toLocalSpaceError(
      nullProto,
      'OPERATION_FAILED',
      'failed'
    );
    expect(wrapped).toBeInstanceOf(LocalSpaceError);
    expect(wrapped.code).toBe('OPERATION_FAILED');
  });
});
