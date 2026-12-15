import type {
  LocalSpacePlugin,
  PluginContext,
  BatchItems,
  BatchResponse,
} from '../types.js';
import { normalizeBatchEntries } from '../utils/helpers.js';
import { createLocalSpaceError, toLocalSpaceError } from '../errors.js';
import {
  createPluginEnvelope,
  hasExactPayloadFields,
  hasOwnPayloadField,
  readOwnPayloadField,
  readPluginEnvelope,
} from '../core/plugin-envelope.js';
import {
  getPluginReadStoredValues,
  getPluginStoredValueRemover,
  getTransactionScopeInternalControls,
  hasPluginInternalOperation,
  markBuiltInStorageTransformPlugin,
  markPluginBackgroundTaskController,
  markPluginValueHidden,
  TTL_BACKGROUND_CLEANUP_OPERATION,
  type PluginBackgroundTaskPause,
} from '../core/plugin-capabilities.js';

export interface TTLPluginOptions {
  /** Default TTL in milliseconds applied when key-specific TTL is not defined */
  defaultTTL?: number;
  /** Per-key TTL overrides in milliseconds */
  keyTTL?: Record<string, number>;
  /** Optional cleanup interval in milliseconds */
  cleanupInterval?: number;
  /**
   * @deprecated Has no effect since 3.0.1: each sweep is a single logical
   * scan of the store.
   */
  cleanupBatchSize?: number;
  /**
   * Callback invoked after an expired key is removed. Background-sweep
   * callbacks are notifications and are not part of the close/destroy barrier.
   */
  onExpire?: (key: string, value: unknown) => Promise<void> | void;
}

type TTLMetadata = {
  timer?: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout> | null;
  timerKind?: 'interval' | 'timeout' | null;
  cleanupPromise?: Promise<void> | null;
  paused?: boolean;
  stopped?: boolean;
};

const MAX_TIMER_DELAY_MS = 2_147_483_647;

type TtlPayloadBody<T> = {
  data: T;
  expiresAt: number;
};

const TTL_METADATA_KEY = '__localspace_ttl_metadata';

const invalidTtlPayload = () =>
  createLocalSpaceError(
    'DESERIALIZATION_FAILED',
    'Failed to read TTL payload: invalid TTL payload.'
  );

const validateVersionedTtlPayload = (
  value: unknown
): TtlPayloadBody<unknown> => {
  const expiresAt =
    value && typeof value === 'object'
      ? readOwnPayloadField(value, 'expiresAt')
      : undefined;
  if (
    !hasExactPayloadFields(value, ['data', 'expiresAt']) ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt)
  ) {
    throw invalidTtlPayload();
  }
  return {
    data: readOwnPayloadField(value, 'data'),
    expiresAt,
  };
};

const validateLegacyTtlPayload = (value: unknown): TtlPayloadBody<unknown> => {
  const hasData =
    !!value && typeof value === 'object' && hasOwnPayloadField(value, 'data');
  const expectedFields = hasData
    ? ['__ls_ttl', 'data', 'expiresAt']
    : ['__ls_ttl', 'expiresAt'];
  const expiresAt =
    value && typeof value === 'object'
      ? readOwnPayloadField(value, 'expiresAt')
      : undefined;
  if (
    !hasExactPayloadFields(value, expectedFields) ||
    typeof expiresAt !== 'number' ||
    (!Number.isFinite(expiresAt) && expiresAt !== Number.POSITIVE_INFINITY)
  ) {
    throw invalidTtlPayload();
  }

  // JSON serialization omits an own `data: undefined` field. Legacy 2.x
  // readers treated that representation as a valid TTL-wrapped undefined.
  return {
    data: hasData ? readOwnPayloadField(value, 'data') : undefined,
    expiresAt,
  };
};

const parseTtlPayload = (value: unknown): TtlPayloadBody<unknown> | null => {
  const envelope = readPluginEnvelope<unknown>(value, 'ttl');
  if (envelope.matched) {
    return validateVersionedTtlPayload(envelope.payload);
  }

  if (
    !value ||
    typeof value !== 'object' ||
    readOwnPayloadField(value, '__ls_ttl') !== true
  ) {
    return null;
  }

  const hasLegacyPayloadFields = ['data', 'expiresAt'].some((field) =>
    hasOwnPayloadField(value, field)
  );
  if (!hasLegacyPayloadFields) {
    return null;
  }

  return validateLegacyTtlPayload(value);
};

const unwrapTtlData = <T>(payload: TtlPayloadBody<unknown>): T | null =>
  (typeof payload.data === 'undefined' ? null : payload.data) as T | null;

const getMetadata = (context: PluginContext): TTLMetadata => {
  const existing = context.metadata[TTL_METADATA_KEY] as
    | TTLMetadata
    | undefined;
  if (existing) {
    return existing;
  }
  const created: TTLMetadata = {
    timer: null,
    cleanupPromise: null,
    paused: false,
    stopped: false,
  };
  context.metadata[TTL_METADATA_KEY] = created;
  return created;
};

const resolveTtl = (
  key: string,
  options: TTLPluginOptions
): number | undefined => {
  if (options.keyTTL && typeof options.keyTTL[key] === 'number') {
    return options.keyTTL[key];
  }
  return options.defaultTTL;
};

const notifyExpired = async (
  key: string,
  value: unknown,
  context: PluginContext,
  options: TTLPluginOptions
): Promise<void> => {
  if (!options.onExpire) {
    return;
  }

  try {
    await options.onExpire(key, value);
  } catch (error) {
    const wrapped = toLocalSpaceError(
      error,
      'OPERATION_FAILED',
      `TTL onExpire callback failed for key "${key}"`,
      { key, operation: 'ttl.onExpire' }
    );

    if (context.config.pluginErrorPolicy === 'strict') {
      throw wrapped;
    }

    console.warn(
      `[localspace] TTL onExpire callback failed for key "${key}"`,
      wrapped
    );
  }
};

const notifyExpiredInBackground = (
  key: string,
  value: unknown,
  context: PluginContext,
  options: TTLPluginOptions
): void => {
  // A periodic sweep has no caller to receive notification failures. More
  // importantly, keeping the sweep dependent on user code would deadlock when
  // onExpire awaits close() on this same instance.
  void notifyExpired(key, value, context, options).catch(() => undefined);
};

const dispatchExpireNotification = async (
  key: string,
  value: unknown,
  context: PluginContext,
  options: TTLPluginOptions
): Promise<void> => {
  if (hasPluginInternalOperation(context, TTL_BACKGROUND_CLEANUP_OPERATION)) {
    notifyExpiredInBackground(key, value, context, options);
    return;
  }
  if (context.transactionScope) {
    const controls = getTransactionScopeInternalControls(
      context.transactionScope
    );
    if (controls) {
      controls.onBeforeCommit(() =>
        notifyExpired(key, value, context, options)
      );
      return;
    }
  }
  await notifyExpired(key, value, context, options);
};

/**
 * Only remove keys that still hold the expired value that was read.
 * Only keys actually removed should trigger a notification.
 */
const removeExpiredKeys = async (
  keys: string[],
  context: PluginContext
): Promise<string[]> => {
  if (context.transactionScope) {
    const controls = getTransactionScopeInternalControls(
      context.transactionScope
    );
    if (controls) {
      return controls.removeStoredValues(
        keys,
        getPluginReadStoredValues(context)
      );
    }
    for (const key of keys) {
      await context.transactionScope.remove(key);
    }
    return keys;
  }

  const removeStoredValues = getPluginStoredValueRemover(context);
  if (removeStoredValues) {
    return removeStoredValues(keys);
  }
  await context.instance.removeItems(keys);
  return keys;
};

const scheduleLongTimeout = (
  context: PluginContext,
  options: TTLPluginOptions,
  metadata: TTLMetadata,
  remainingMs: number
): void => {
  if (metadata.paused || metadata.stopped) {
    return;
  }
  const delay = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
  const nextRemaining = remainingMs - delay;
  metadata.timerKind = 'timeout';
  metadata.timer = setTimeout(() => {
    metadata.timer = null;
    metadata.timerKind = null;
    if (metadata.paused || metadata.stopped) {
      return;
    }
    if (nextRemaining > 0) {
      scheduleLongTimeout(context, options, metadata, nextRemaining);
      return;
    }
    void cleanupExpired(context, metadata);
    if (options.cleanupInterval) {
      scheduleLongTimeout(context, options, metadata, options.cleanupInterval);
    }
  }, delay);
  (metadata.timer as { unref?: () => void }).unref?.();
};

const scheduleCleanup = (
  context: PluginContext,
  options: TTLPluginOptions,
  metadata: TTLMetadata
) => {
  if (metadata.paused || metadata.stopped) {
    return;
  }
  const interval = options.cleanupInterval;
  if (!interval || !Number.isFinite(interval) || interval <= 0) {
    return;
  }
  if (metadata.timer) {
    return;
  }
  if (interval > MAX_TIMER_DELAY_MS) {
    scheduleLongTimeout(context, options, metadata, interval);
    return;
  }
  metadata.timerKind = 'interval';
  metadata.timer = setInterval(() => {
    if (!metadata.paused && !metadata.stopped) {
      void cleanupExpired(context, metadata);
    }
  }, interval);
  // A periodic sweep must not keep a Node.js or React Native process alive.
  (metadata.timer as { unref?: () => void }).unref?.();
};

const stopCleanupTimer = (metadata: TTLMetadata): boolean => {
  if (!metadata.timer) {
    return false;
  }
  if (metadata.timerKind === 'timeout') {
    clearTimeout(metadata.timer);
  } else {
    clearInterval(metadata.timer);
  }
  metadata.timer = null;
  metadata.timerKind = null;
  return true;
};

const pauseCleanup = (
  context: PluginContext,
  options: TTLPluginOptions
): PluginBackgroundTaskPause => {
  const metadata = getMetadata(context);
  metadata.paused = true;
  const shouldResume = stopCleanupTimer(metadata);
  const cleanupPromise = metadata.cleanupPromise;
  let resumed = false;

  return {
    pending: cleanupPromise !== null && cleanupPromise !== undefined,
    settled: cleanupPromise?.catch(() => undefined) ?? Promise.resolve(),
    resume: () => {
      if (resumed) {
        return;
      }
      resumed = true;
      if (metadata.stopped) {
        return;
      }
      metadata.paused = false;
      if (shouldResume) {
        scheduleCleanup(context, options, metadata);
      }
    },
  };
};

const cleanupExpired = (
  context: PluginContext,
  metadata: TTLMetadata
): Promise<void> => {
  if (metadata.cleanupPromise) {
    return metadata.cleanupPromise;
  }
  const cleanupPromise = (async () => {
    // While TTL is active, keys() is a logical scan: every entry passes
    // through afterGetItems, which removes expired values, so the sweep needs
    // no second read pass.
    await (
      context.instance.keys as (
        internalOperation: typeof TTL_BACKGROUND_CLEANUP_OPERATION
      ) => Promise<string[]>
    )(TTL_BACKGROUND_CLEANUP_OPERATION);
  })();

  metadata.cleanupPromise = cleanupPromise;
  void cleanupPromise
    .catch(() => undefined)
    .finally(() => {
      if (metadata.cleanupPromise === cleanupPromise) {
        metadata.cleanupPromise = null;
      }
    });
  return cleanupPromise;
};

const createTtlPlugin = (options: TTLPluginOptions = {}): LocalSpacePlugin => ({
  name: 'ttl',
  priority: 10,
  onInit: async (context) => {
    const metadata = getMetadata(context);
    metadata.stopped = false;
    metadata.paused = false;
    scheduleCleanup(context, options, metadata);
  },
  onDestroy: async (context) => {
    const metadata = getMetadata(context);
    metadata.stopped = true;
    metadata.paused = true;
    stopCleanupTimer(metadata);
    await metadata.cleanupPromise?.catch(() => undefined);
  },
  beforeSet: async <T>(key: string, value: T): Promise<T> => {
    const ttlMs = resolveTtl(key, options);
    if (!ttlMs || ttlMs <= 0 || !Number.isFinite(ttlMs)) {
      return value;
    }
    return createPluginEnvelope('ttl', {
      data: value,
      expiresAt: Date.now() + ttlMs,
    }) as unknown as T;
  },
  afterGet: async <T>(
    key: string,
    value: T | null,
    context: PluginContext
  ): Promise<T | null> => {
    const payload = parseTtlPayload(value);
    if (!payload) {
      return value;
    }

    if (payload.expiresAt <= Date.now()) {
      markPluginValueHidden(context, key);
      const removed = await removeExpiredKeys([key], context).then(
        (removedKeys) => removedKeys.length > 0,
        () => false
      );
      if (removed) {
        await dispatchExpireNotification(key, payload.data, context, options);
      }
      return null;
    }

    return unwrapTtlData<T>(payload);
  },
  beforeSetItems: async <T>(
    entries: BatchItems<T>,
    _context: PluginContext
  ): Promise<BatchItems<T>> => {
    const normalized = normalizeBatchEntries(entries);
    const now = Date.now();
    const wrapped = normalized.map(({ key, value }) => {
      const ttlMs = resolveTtl(key, options);
      if (!ttlMs || ttlMs <= 0 || !Number.isFinite(ttlMs)) {
        return { key, value };
      }
      return {
        key,
        value: createPluginEnvelope('ttl', {
          data: value,
          expiresAt: now + ttlMs,
        }) as unknown as T,
      };
    });
    return wrapped;
  },
  afterGetItems: async <T>(
    entries: BatchResponse<T>,
    context: PluginContext
  ): Promise<BatchResponse<T>> => {
    const now = Date.now();
    const isBackgroundCleanup = hasPluginInternalOperation(
      context,
      TTL_BACKGROUND_CLEANUP_OPERATION
    );
    const expiredByKey = new Map<string, unknown>();
    const nonExpiredKeys = new Set<string>();

    const parsedEntries = entries.map(({ key, value }) => {
      let payload: TtlPayloadBody<unknown> | null;
      try {
        payload = parseTtlPayload(value);
      } catch (error) {
        if (isBackgroundCleanup) {
          // Skip malformed TTL envelopes during periodic background sweeps so
          // one corrupt record does not prevent sweeping valid expired keys.
          markPluginValueHidden(context, key);
          return { key, value, expired: false as const, data: null };
        }
        throw error;
      }
      if (!payload) {
        if (value !== null) {
          nonExpiredKeys.add(key);
        }
        return { key, value, expired: false as const, data: value };
      }
      if (payload.expiresAt <= now) {
        if (!expiredByKey.has(key)) {
          expiredByKey.set(key, payload.data);
        }
        return { key, value, expired: true as const, data: payload.data };
      }
      nonExpiredKeys.add(key);
      return {
        key,
        value,
        expired: false as const,
        data: unwrapTtlData<T>(payload),
      };
    });

    const expiredKeys: string[] = [];
    const expiredEntries: Array<{ key: string; value: unknown }> = [];
    for (const [key, data] of expiredByKey.entries()) {
      if (nonExpiredKeys.has(key)) {
        // A later read in the same batch already observed a fresh value for
        // this key; leave storage intact and do not hide the fresh slot.
        continue;
      }
      markPluginValueHidden(context, key);
      expiredKeys.push(key);
      expiredEntries.push({ key, value: data });
    }

    const result = parsedEntries.map((entry) =>
      entry.expired
        ? { key: entry.key, value: null }
        : { key: entry.key, value: entry.data as T | null }
    );

    // Remove expired keys in batch
    if (expiredKeys.length > 0) {
      const removedKeys = new Set(
        await removeExpiredKeys(expiredKeys, context).catch(() => [])
      );
      // Notify only after every expired key has been removed, at most once per key.
      for (const entry of expiredEntries) {
        if (removedKeys.has(entry.key)) {
          await dispatchExpireNotification(
            entry.key,
            entry.value,
            context,
            options
          );
        }
      }
    }

    return result;
  },
});

const snapshotTtlOptions = (
  options: TTLPluginOptions = {}
): TTLPluginOptions => ({
  defaultTTL: options.defaultTTL,
  keyTTL: options.keyTTL ? { ...options.keyTTL } : undefined,
  cleanupInterval: options.cleanupInterval,
  cleanupBatchSize: options.cleanupBatchSize,
  onExpire: options.onExpire,
});

export const ttlPlugin = (options: TTLPluginOptions = {}): LocalSpacePlugin => {
  const snapshot = snapshotTtlOptions(options);
  const plugin = markPluginBackgroundTaskController(
    createTtlPlugin(snapshot),
    (context) => pauseCleanup(context, snapshot)
  );
  return markBuiltInStorageTransformPlugin(plugin, 'ttl');
};

export default ttlPlugin;
