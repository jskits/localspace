import type { LocalSpacePlugin, PluginContext } from '../src';

export interface StorageNotification {
  driver: string | null;
  key: string | null;
  operation: 'set' | 'remove' | 'clear' | 'dropInstance';
  source: string;
  timestamp: number;
}

export interface BroadcastNotificationOptions {
  channelName?: string;
  onMessage?: (
    message: StorageNotification,
    context: PluginContext
  ) => Promise<void> | void;
  onError?: (error: unknown, context: PluginContext) => Promise<void> | void;
}

type NotificationMetadata = {
  channel?: BroadcastChannel;
  channelName?: string;
  source: string;
  inTransaction: boolean;
  pendingTransactionNotifications: Array<{
    key: string | null;
    operation: StorageNotification['operation'];
    driver: string | null;
  }>;
};

const METADATA_KEY = '__broadcast_notification_plugin';

const defaultChannelName = (context: PluginContext): string =>
  `localspace-notifications:${JSON.stringify([
    context.driver,
    context.config.bucket?.name ?? null,
    context.config.name ?? 'localforage',
    context.config.storeName ?? 'keyvaluepairs',
  ])}`;

const runInBackground = (operation: Promise<void>): void => {
  operation.catch(() => undefined);
};

const isStorageNotification = (
  value: unknown
): value is StorageNotification => {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<StorageNotification>;
  return (
    (candidate.driver === null || typeof candidate.driver === 'string') &&
    (candidate.key === null || typeof candidate.key === 'string') &&
    (candidate.operation === 'set' ||
      candidate.operation === 'remove' ||
      candidate.operation === 'clear' ||
      candidate.operation === 'dropInstance') &&
    typeof candidate.source === 'string' &&
    typeof candidate.timestamp === 'number' &&
    Number.isFinite(candidate.timestamp)
  );
};

const getMetadata = (context: PluginContext): NotificationMetadata => {
  const existing = context.metadata[METADATA_KEY] as
    | NotificationMetadata
    | undefined;
  if (existing) {
    return existing;
  }

  const metadata: NotificationMetadata = {
    source:
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2),
    inTransaction: false,
    pendingTransactionNotifications: [],
  };
  context.metadata[METADATA_KEY] = metadata;
  return metadata;
};

/**
 * Example only: broadcasts best-effort item, batch, clear, and drop change
 * notifications. It does not replicate values or guarantee delivery/order.
 * Default channels are isolated by driver and storage namespace. A custom
 * shared channel can use message.driver to filter notifications by backend.
 */
export const broadcastNotificationPlugin = (
  options: BroadcastNotificationOptions = {}
): LocalSpacePlugin => {
  const reportError = async (
    error: unknown,
    context: PluginContext,
    message: string
  ): Promise<void> => {
    try {
      if (options.onError) {
        await options.onError(error, context);
      } else {
        console.error(`[localspace example] ${message}`, error);
      }
    } catch (reportingError) {
      console.error(
        '[localspace example] broadcast notification error handler failed',
        reportingError
      );
    }
  };

  const receive = async (
    message: StorageNotification,
    context: PluginContext
  ): Promise<void> => {
    try {
      await options.onMessage?.(message, context);
    } catch (error) {
      await reportError(
        error,
        context,
        'broadcast notification handler failed'
      );
    }
  };

  const ensureChannel = (context: PluginContext): BroadcastChannel | undefined => {
    if (typeof BroadcastChannel === 'undefined') {
      return undefined;
    }

    const metadata = getMetadata(context);
    const desiredName = options.channelName ?? defaultChannelName(context);
    if (metadata.channel && metadata.channelName === desiredName) {
      return metadata.channel;
    }

    if (metadata.channel) {
      try {
        metadata.channel.close();
      } catch {
        // Ignore close error while rotating to a new driver channel.
      }
      metadata.channel = undefined;
      metadata.channelName = undefined;
    }

    try {
      const channel = new BroadcastChannel(desiredName);
      // Avoid closing over an ephemeral write PluginContext (operationState,
      // transactionScope) for the lifetime of the BroadcastChannel.
      const { instance, instanceToken, driver, metadata: sharedMetadata } = context;
      channel.onmessage = (event) => {
        const message: unknown = event.data;
        if (!isStorageNotification(message)) {
          return;
        }
        if (message.source !== metadata.source) {
          const messageContext: PluginContext = {
            instance,
            instanceToken,
            driver: instance.driver() ?? driver,
            config: instance.config(),
            metadata: sharedMetadata,
            operation: null,
            operationState: Object.create(null) as Record<string, unknown>,
          };
          runInBackground(receive(message, messageContext));
        }
      };
      metadata.channel = channel;
      metadata.channelName = desiredName;
      return channel;
    } catch (error) {
      runInBackground(
        reportError(
          error,
          context,
          'broadcast notification channel initialization failed'
        )
      );
      return undefined;
    }
  };

  const post = (
    context: PluginContext,
    key: string | null,
    operation: StorageNotification['operation'],
    driver: string | null = context.driver
  ) => {
    const metadata = getMetadata(context);
    const channel = ensureChannel(context);
    try {
      channel?.postMessage({
        driver,
        key,
        operation,
        source: metadata.source,
        timestamp: Date.now(),
      } satisfies StorageNotification);
    } catch (error) {
      runInBackground(
        reportError(error, context, 'broadcast notification send failed')
      );
    }
  };

  const send = (
    context: PluginContext,
    key: string | null,
    operation: StorageNotification['operation']
  ) => {
    const metadata = getMetadata(context);
    if (context.transactionScope && metadata.inTransaction) {
      metadata.pendingTransactionNotifications.push({
        key,
        operation,
        driver: context.driver,
      });
      return;
    }
    if (!context.transactionScope && metadata.inTransaction) {
      // Clear any leftover buffered state if a previous transaction aborted
      // before afterRunTransaction ran.
      metadata.inTransaction = false;
      metadata.pendingTransactionNotifications = [];
    }
    post(context, key, operation);
  };

  return {
    name: 'broadcast-notification',
    onInit: (context) => {
      ensureChannel(context);
    },
    onDestroy: (context) => {
      const metadata = getMetadata(context);
      metadata.inTransaction = false;
      metadata.pendingTransactionNotifications = [];
      try {
        metadata.channel?.close();
      } catch (error) {
        runInBackground(
          reportError(
            error,
            context,
            'broadcast notification channel close failed'
          )
        );
      } finally {
        metadata.channel = undefined;
        metadata.channelName = undefined;
      }
    },
    beforeRunTransaction: (_mode, context) => {
      const metadata = getMetadata(context);
      metadata.inTransaction = true;
      metadata.pendingTransactionNotifications = [];
    },
    afterRunTransaction: (_mode, context) => {
      const metadata = getMetadata(context);
      const pending = metadata.pendingTransactionNotifications;
      metadata.inTransaction = false;
      metadata.pendingTransactionNotifications = [];
      for (const item of pending) {
        post(context, item.key, item.operation, item.driver);
      }
    },
    afterSet: (key, _value, context) => {
      send(context, key, 'set');
    },
    afterRemove: (key, context) => {
      send(context, key, 'remove');
    },
    afterClear: (context) => {
      send(context, null, 'clear');
    },
    afterDropInstance: (dropOptions, context) => {
      const currentName = context.config.name ?? 'localforage';
      const currentStore = context.config.storeName ?? 'keyvaluepairs';
      if (
        dropOptions?.bucket?.name !== undefined &&
        dropOptions.bucket.name !== context.config.bucket?.name
      ) {
        return;
      }
      if (dropOptions?.name && dropOptions.name !== currentName) {
        return;
      }
      if (dropOptions?.storeName && dropOptions.storeName !== currentStore) {
        return;
      }
      send(context, null, 'dropInstance');
    },
  };
};
