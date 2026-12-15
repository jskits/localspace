import { describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { LocalSpace } from '../src/localspace';
import { encryptionPlugin, ttlPlugin } from '../src/index';

import { createPluginEnvelope } from '../src/core/plugin-envelope';
import { getRawMemoryValue, setRawMemoryValue } from './utils/raw-memory';

describe('TTL background sweep', () => {
  it('leaves malformed TTL records in place and sweeps valid expirations', async () => {
    const config = { name: 'ttl-malformed-sweep', storeName: 'store' };
    const onExpire = vi.fn();
    const store = new LocalSpace({
      ...config,
      driver: 'memoryStorageWrapper',
      plugins: [ttlPlugin({ defaultTTL: 1, cleanupInterval: 10, onExpire })],
    });
    const corrupt = createPluginEnvelope('ttl', { expiresAt: 'bad', data: 1 });
    await setRawMemoryValue(config, 'corrupt', corrupt);
    try {
      await store.setItem('expired', 2);
      await vi.waitFor(() => expect(onExpire).toHaveBeenCalledWith('expired', 2));
      expect(await getRawMemoryValue(config, 'corrupt')).toEqual(corrupt);
      await expect(store.getItems(['corrupt'])).rejects.toMatchObject({
        code: 'DESERIALIZATION_FAILED',
      });
    } finally {
      await store.close();
    }
  });

  it('reads every stored entry once per sweep', async () => {
    const subtle = webcrypto.subtle as unknown as SubtleCrypto;
    const decrypt = vi.fn(subtle.decrypt.bind(subtle));
    const countingSubtle = new Proxy(subtle, {
      get: (target, property) => {
        if (property === 'decrypt') return decrypt;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    let expired = 0;
    let sweepExpired!: () => void;
    const swept = new Promise<void>((resolve) => {
      sweepExpired = resolve;
    });
    const store = new LocalSpace({
      name: 'ttl-sweep-single-pass',
      driver: 'memoryStorageWrapper',
      plugins: [
        ttlPlugin({
          keyTTL: { old1: 5, old2: 5 },
          cleanupInterval: 25,
          onExpire: () => {
            expired += 1;
            if (expired === 2) sweepExpired();
          },
        }),
        encryptionPlugin({ key: 'k'.repeat(32), subtle: countingSubtle }),
      ],
    });
    await store.setItems([
      { key: 'old1', value: 1 },
      { key: 'old2', value: 2 },
      { key: 'live1', value: 3 },
      { key: 'live2', value: 4 },
      { key: 'live3', value: 5 },
    ]);
    decrypt.mockClear();

    await swept;
    await store.close();

    expect(decrypt).toHaveBeenCalledTimes(5);
  });
});
