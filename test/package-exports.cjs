const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const packageJson = require('../package.json');

async function main() {
  assert.equal(packageJson.exports['.'].require.types, './dist/index.d.cts');
  assert.equal(
    packageJson.exports['./react-native'].require.types,
    './dist/react-native.d.cts'
  );
  assert.equal(
    fs.existsSync(path.join(__dirname, '../dist/index.d.cts')),
    true
  );
  assert.equal(
    fs.existsSync(path.join(__dirname, '../dist/react-native.d.cts')),
    true
  );

  const cjs = require('localspace');
  assert.equal(typeof cjs.LocalSpace, 'function');
  assert.equal(typeof cjs.default?.setItem, 'function');
  assert.equal(typeof cjs.ttlPlugin, 'function');
  assert.equal(typeof cjs.encryptionPlugin, 'function');
  assert.equal(typeof cjs.legacyEncryptionMigrationPlugin, 'function');
  assert.equal('syncPlugin' in cjs, false);
  assert.equal('quotaPlugin' in cjs, false);
  assert.equal('setDeprecationWarnings' in cjs, false);
  assert.throws(
    () => require('localspace/src/localspace'),
    (error) => error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  );
  assert.throws(
    () =>
      cjs.encryptionPlugin({
        key: '0123456789abcdef0123456789abcdef',
        algorithm: { name: 'AES-CBC', iv: new Uint8Array(16) },
      }),
    (error) =>
      error?.code === 'INVALID_CONFIG' &&
      error.message.includes('supports only AES-GCM')
  );
  const legacyMigrationPlugin = cjs.legacyEncryptionMigrationPlugin({
    key: '0123456789abcdef0123456789abcdef',
    algorithm: { name: 'AES-CBC' },
  });
  assert.equal(legacyMigrationPlugin.name, 'encryption');

  const cjsReactNative = require('localspace/react-native');
  assert.equal(typeof cjsReactNative.createReactNativeInstance, 'function');
  assert.equal(
    typeof cjsReactNative.installReactNativeAsyncStorageDriver,
    'function'
  );
  assert.equal('setDeprecationWarnings' in cjsReactNative, false);

  // Verify dual-bundle singleton sharing (CJS): installReactNativeAsyncStorageDriver,
  // instanceof LocalSpaceError, and shared AsyncStorage adapter store registry.
  await cjsReactNative.installReactNativeAsyncStorageDriver();
  const cjsValues = new Map();
  const cjsAdapter = {
    getItem: async (key) => cjsValues.get(key) ?? null,
    setItem: async (key, value) => {
      cjsValues.set(key, value);
    },
    removeItem: async (key) => {
      cjsValues.delete(key);
    },
    getAllKeys: async () => [...cjsValues.keys()],
  };
  const cjsInstalledRn = cjs.default.createInstance({
    name: 'cjs-installed-rn',
    storeName: 'named',
    driver: cjs.default.REACTNATIVEASYNCSTORAGE,
    reactNativeAsyncStorage: cjsAdapter,
  });
  await cjsInstalledRn.ready();
  await cjsInstalledRn.setItem('k', 'v');
  assert.equal(await cjsInstalledRn.getItem('k'), 'v');
  await cjsInstalledRn.close();

  await assert.rejects(
    cjsReactNative.createReactNativeInstance(cjs.default, {
      name: 'cjs-invalid-rn',
      reactNativeAsyncStorage: {},
    }),
    (error) =>
      error instanceof cjs.LocalSpaceError && error.code === 'INVALID_CONFIG'
  );

  const originalRuntimeStorage = global.__LOCALSPACE_ASYNC_STORAGE__;
  const runtimeStorage = {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  };
  const configuredStorage = {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    getAllKeys: async () => [],
  };
  const context = {
    _defaultConfig: { storeName: 'keyvaluepairs' },
    _dbInfo: null,
  };
  try {
    global.__LOCALSPACE_ASYNC_STORAGE__ = runtimeStorage;
    await assert.rejects(
      cjsReactNative.reactNativeAsyncStorageDriver._initStorage.call(context, {
        name: 'runtime-global-must-be-ignored',
        storeName: 'store',
      }),
      (error) =>
        error?.code === 'DRIVER_UNAVAILABLE' &&
        error?.details?.reason === 'adapter-not-configured'
    );
    await cjsReactNative.reactNativeAsyncStorageDriver._initStorage.call(
      context,
      {
        name: 'explicit-adapter',
        storeName: 'store',
        reactNativeAsyncStorage: configuredStorage,
      }
    );
    assert.equal(context._dbInfo.asyncStorage, configuredStorage);
  } finally {
    if (originalRuntimeStorage === undefined) {
      delete global.__LOCALSPACE_ASYNC_STORAGE__;
    } else {
      global.__LOCALSPACE_ASYNC_STORAGE__ = originalRuntimeStorage;
    }
  }

  // Keep the first bundle's store alive while the other bundle is loaded.
  const memoryOptions = { name: 'dual-memory', driver: cjs.default.MEMORY };
  const cjsMemory = new cjs.LocalSpace(memoryOptions);
  await cjsMemory.setItem('n', 41);
  const esm = await import('localspace');
  const esmMemory = new esm.LocalSpace({
    ...memoryOptions,
    drivers: [esm.memoryDriver],
  });
  assert.equal(await esmMemory.getItem('n'), 41);
  await esmMemory.runTransaction('readwrite', async (tx) => {
    await tx.set('n', (await tx.get('n')) + 1);
  });
  assert.equal(await cjsMemory.getItem('n'), 42);
  await esmMemory.close();
  assert.equal(await cjsMemory.getItem('n'), 42);
  await cjsMemory.close();

  assert.equal(typeof esm.LocalSpace, 'function');
  assert.equal(typeof esm.default?.setItem, 'function');
  assert.equal(typeof esm.default?.capabilities, 'function');
  assert.equal(typeof esm.registerDriver, 'function');
  assert.equal(typeof esm.legacyEncryptionMigrationPlugin, 'function');
  assert.equal('syncPlugin' in esm, false);
  assert.equal('quotaPlugin' in esm, false);
  assert.equal('setDeprecationWarnings' in esm, false);
  await assert.rejects(
    import('localspace/src/localspace'),
    (error) => error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  );

  const esmReactNative = await import('localspace/react-native');
  assert.equal(typeof esmReactNative.createReactNativeInstance, 'function');
  assert.equal('setDeprecationWarnings' in esmReactNative, false);

  // Verify dual-bundle singleton sharing (ESM): installReactNativeAsyncStorageDriver,
  // instanceof LocalSpaceError, and shared AsyncStorage adapter store registry.
  await esmReactNative.installReactNativeAsyncStorageDriver();
  const esmValues = new Map();
  const esmAdapter = {
    getItem: async (key) => esmValues.get(key) ?? null,
    setItem: async (key, value) => {
      esmValues.set(key, value);
    },
    removeItem: async (key) => {
      esmValues.delete(key);
    },
    getAllKeys: async () => [...esmValues.keys()],
  };
  const esmInstalledRn = esm.default.createInstance({
    name: 'esm-installed-rn',
    storeName: 'named',
    driver: esm.default.REACTNATIVEASYNCSTORAGE,
    reactNativeAsyncStorage: esmAdapter,
  });
  await esmInstalledRn.ready();
  await esmInstalledRn.setItem('k', 'v');
  assert.equal(await esmInstalledRn.getItem('k'), 'v');
  const esmPeer = await esmReactNative.createReactNativeInstance(esm.default, {
    name: 'esm-installed-rn',
    storeName: 'named',
    reactNativeAsyncStorage: esmAdapter,
  });
  const esmDefault = await esmReactNative.createReactNativeInstance(
    esm.default,
    {
      name: 'esm-installed-rn',
      reactNativeAsyncStorage: esmAdapter,
    }
  );
  await esmPeer.dropInstance({ name: 'esm-installed-rn', storeName: 'named' });
  await esmInstalledRn.setItem('after-drop', 'v2');
  assert.deepEqual(await esmDefault.keys(), []);
  await esmDefault.close();
  await esmPeer.close();
  await esmInstalledRn.close();

  await assert.rejects(
    esmReactNative.createReactNativeInstance(esm.default, {
      name: 'esm-invalid-rn',
      reactNativeAsyncStorage: {},
    }),
    (error) =>
      error instanceof esm.LocalSpaceError && error.code === 'INVALID_CONFIG'
  );

  // CJS and ESM drivers can concurrently register stores on one adapter.
  const shared = { name: 'mixed-rn', reactNativeAsyncStorage: esmAdapter };
  const first = await cjsReactNative.createReactNativeInstance(cjs.default, {
    ...shared,
    storeName: 'a',
  });
  const second = await esmReactNative.createReactNativeInstance(esm.default, {
    ...shared,
    storeName: 'b',
  });
  const parent = await esmReactNative.createReactNativeInstance(esm.default, shared);
  await Promise.all([first.setItem('x', 1), second.setItem('y', 2)]);
  assert.deepEqual(await parent.keys(), []);
  await second.dropInstance({ name: shared.name });
  await first.setItem('z', 3);
  assert.deepEqual(await parent.keys(), []);
  await Promise.all([first.close(), second.close(), parent.close()]);

  // Operation metadata, transform ordering and transaction controls must
  // cross the CJS/ESM boundary together.
  for (const [host, plugins] of [
    [cjs, esm],
    [esm, cjs],
  ]) {
    const notifications = [];
    const mixed = new host.LocalSpace({
      name: 'mixed-transforms',
      driver: host.default.MEMORY,
      plugins: [
        plugins.ttlPlugin({
          keyTTL: { stale: 1 },
          onExpire: (key) => notifications.push(key),
        }),
        plugins.compressionPlugin({ threshold: 1 }),
        plugins.encryptionPlugin({ key: '0123456789abcdef' }),
        { name: 'fallback', afterGet: (_key, value) => value ?? 'fallback' },
      ],
    });
    const text = 'message'.repeat(500);
    await mixed.setItem('live', text);
    assert.equal(await mixed.getItem('live'), text);
    await mixed.setItem('stale', text);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await mixed.runTransaction('readwrite', async (scope) => {
      assert.equal(await scope.get('stale'), null);
      assert.deepEqual(notifications, []);
    });
    assert.deepEqual(notifications, ['stale']);
    assert.deepEqual(await mixed.keys(), ['live']);
    await mixed.close();
  }

  await cjs.registerDriver(
    { ...cjs.memoryDriver, getItem: async () => 'registered-by-app' },
    { overwrite: true }
  );
  const duplicate = await import('../dist/index.esm.js?duplicate');
  for (const bundle of [cjs, esm, duplicate]) {
    const store = new bundle.LocalSpace(memoryOptions);
    assert.equal(await store.getItem('key'), 'registered-by-app');
    await store.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
