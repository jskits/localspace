import { expect, it } from 'vitest';

it('keeps adapter identity when the shared symbol is already occupied', async () => {
  const key = Symbol.for('localspace.asyncStorageAdapterSources.v3');
  const occupied = Object.freeze({});
  Object.defineProperty(globalThis, key, { value: occupied });
  const { getAsyncStorageAdapterSource, setAsyncStorageAdapterSource } =
    await import('../src/core/async-storage-adapter');
  const adapter = {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    getAllKeys: async () => [],
  };
  const snapshot = Object.freeze({ ...adapter });
  setAsyncStorageAdapterSource(snapshot, adapter);
  expect(getAsyncStorageAdapterSource(snapshot)).toBe(adapter);
  expect(Reflect.get(globalThis, key)).toBe(occupied);
});
