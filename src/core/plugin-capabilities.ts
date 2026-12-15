import type {
  LocalSpacePlugin,
  PluginContext,
  TransactionScope,
} from '../types.js';

export type BuiltInStorageTransformKind = 'encryption' | 'compression' | 'ttl';

const STORAGE_TRANSFORM_KIND = Symbol.for(
  'localspace.internal.storage-transform-kind.v3'
);
const BACKGROUND_TASK_CONTROLLER = Symbol.for(
  'localspace.internal.background-task-controller.v3'
);
export const TTL_BACKGROUND_CLEANUP_OPERATION = Symbol.for(
  'localspace.internal.ttl-background-cleanup.v3'
);
const STORAGE_TRANSFORM_KINDS = new Set<BuiltInStorageTransformKind>([
  'encryption',
  'compression',
  'ttl',
]);

type MarkedPlugin = LocalSpacePlugin & {
  [STORAGE_TRANSFORM_KIND]?: BuiltInStorageTransformKind;
  [BACKGROUND_TASK_CONTROLLER]?: PluginBackgroundTaskController;
};

export type PluginBackgroundTaskPause = {
  pending: boolean;
  settled: Promise<void>;
  resume(): void;
};

type PluginBackgroundTaskController = (
  context: PluginContext
) => PluginBackgroundTaskPause;

/**
 * Removes the given stored keys only while each still holds the value read by
 * the current operation, and resolves to the keys it removed.
 */
export type PluginStoredValueRemover = (keys: string[]) => Promise<string[]>;

export type TransactionScopeInternalControls = {
  removeStoredValues: (
    keys: string[],
    readValues?: ReadonlyMap<string, unknown>
  ) => Promise<string[]>;
  onBeforeCommit: (callback: () => Promise<void> | void) => void;
};

type SharedPluginCapabilityMaps = {
  transactionControls: WeakMap<
    TransactionScope,
    TransactionScopeInternalControls
  >;
  contextStates: WeakMap<PluginContext, PluginContextInternalState>;
};

const SHARED_CAPABILITY_MAPS_SYMBOL = Symbol.for(
  'localspace.internal.plugin-capability-maps.v3'
);

const getSharedCapabilityMaps = (): SharedPluginCapabilityMaps => {
  const scope = globalThis as Record<PropertyKey, unknown>;
  const existing = scope[SHARED_CAPABILITY_MAPS_SYMBOL] as
    | Partial<SharedPluginCapabilityMaps>
    | undefined;
  if (
    existing &&
    existing.transactionControls instanceof WeakMap &&
    existing.contextStates instanceof WeakMap
  ) {
    return existing as SharedPluginCapabilityMaps;
  }
  const created: SharedPluginCapabilityMaps = {
    transactionControls: new WeakMap(),
    contextStates: new WeakMap(),
  };
  try {
    Object.defineProperty(scope, SHARED_CAPABILITY_MAPS_SYMBOL, {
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

const sharedCapabilityMaps = getSharedCapabilityMaps();
const transactionScopeInternalControls =
  sharedCapabilityMaps.transactionControls;

export const setTransactionScopeInternalControls = (
  scope: TransactionScope,
  controls: TransactionScopeInternalControls
): void => {
  transactionScopeInternalControls.set(scope, controls);
};

export const getTransactionScopeInternalControls = (
  scope: TransactionScope
): TransactionScopeInternalControls | null =>
  transactionScopeInternalControls.get(scope) ?? null;

type PluginContextInternalState = {
  operation?: PluginInternalOperation;
  hiddenKeys?: Set<string>;
  removeStoredValues?: PluginStoredValueRemover;
  readStoredValues?: Map<string, unknown>;
};

const pluginContextInternalStates = sharedCapabilityMaps.contextStates;

const getPluginContextInternalState = (
  context: PluginContext
): PluginContextInternalState => {
  const existing = pluginContextInternalStates.get(context);
  if (existing) {
    return existing;
  }
  const created: PluginContextInternalState = {};
  pluginContextInternalStates.set(context, created);
  return created;
};

export const sharePluginContextInternalState = (
  source: PluginContext,
  target: PluginContext
): void => {
  pluginContextInternalStates.set(
    target,
    getPluginContextInternalState(source)
  );
};

export type PluginInternalOperation = typeof TTL_BACKGROUND_CLEANUP_OPERATION;

export const markPluginInternalOperation = (
  context: PluginContext,
  operation: PluginInternalOperation | undefined
): void => {
  if (!operation) {
    return;
  }
  getPluginContextInternalState(context).operation = operation;
};

export const hasPluginInternalOperation = (
  context: PluginContext,
  operation: PluginInternalOperation
): boolean =>
  getPluginContextInternalState(context).operation === operation;

export const markPluginValueHidden = (
  context: PluginContext,
  key: string
): void => {
  const state = getPluginContextInternalState(context);
  const hiddenKeys = state.hiddenKeys ?? new Set<string>();
  hiddenKeys.add(key);
  state.hiddenKeys = hiddenKeys;
};

export const isPluginValueHidden = (
  context: PluginContext,
  key: string
): boolean =>
  getPluginContextInternalState(context).hiddenKeys?.has(key) ?? false;

export const setPluginStoredValueRemover = (
  context: PluginContext,
  remover: PluginStoredValueRemover
): void => {
  getPluginContextInternalState(context).removeStoredValues = remover;
};

export const getPluginStoredValueRemover = (
  context: PluginContext
): PluginStoredValueRemover | null =>
  getPluginContextInternalState(context).removeStoredValues ?? null;

export const setPluginReadStoredValues = (
  context: PluginContext,
  readValues: Map<string, unknown>
): void => {
  getPluginContextInternalState(context).readStoredValues = readValues;
};

export const getPluginReadStoredValues = (
  context: PluginContext
): ReadonlyMap<string, unknown> | undefined =>
  getPluginContextInternalState(context).readStoredValues;

export const markBuiltInStorageTransformPlugin = <T extends LocalSpacePlugin>(
  plugin: T,
  kind: BuiltInStorageTransformKind
): T => {
  Object.defineProperty(plugin, STORAGE_TRANSFORM_KIND, {
    value: kind,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  return plugin;
};

export const getBuiltInStorageTransformKind = (
  plugin: LocalSpacePlugin
): BuiltInStorageTransformKind | null => {
  const kind = (plugin as MarkedPlugin)[STORAGE_TRANSFORM_KIND];
  return kind && STORAGE_TRANSFORM_KINDS.has(kind) ? kind : null;
};

export const markPluginBackgroundTaskController = <T extends LocalSpacePlugin>(
  plugin: T,
  controller: PluginBackgroundTaskController
): T => {
  Object.defineProperty(plugin, BACKGROUND_TASK_CONTROLLER, {
    value: controller,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  return plugin;
};

export const getPluginBackgroundTaskController = (
  plugin: LocalSpacePlugin
): PluginBackgroundTaskController | null =>
  (plugin as MarkedPlugin)[BACKGROUND_TASK_CONTROLLER] ?? null;
