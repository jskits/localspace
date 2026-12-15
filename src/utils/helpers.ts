import type { BatchItems, KeyValuePair } from '../types.js';
import { createLocalSpaceError } from '../errors.js';

/**
 * Check if value is in array
 */
export function includes<T>(arr: T[], value: T): boolean {
  return arr.indexOf(value) !== -1;
}

/**
 * Check if value is array
 */
export function isArray<T>(value: T | T[]): value is T[] {
  return Array.isArray(value);
}

/**
 * Normalize key (convert to string)
 */
const warnedNonStringKeyTypes = new Set<string>();

export function normalizeKey(key: unknown): string {
  if (typeof key !== 'string') {
    const keyType = typeof key;
    // Warn once per offending type; batch/loop misuse should not flood the console.
    if (!warnedNonStringKeyTypes.has(keyType)) {
      warnedNonStringKeyTypes.add(keyType);
      console.warn(
        `key passed to LocalSpace API is not a string (got ${keyType}). Using String() to convert. Further ${keyType} keys are converted silently.`
      );
    }
    return String(key);
  }
  return key;
}

/**
 * Extend object (shallow merge)
 */
export function extend<T extends object>(
  target: T,
  ...sources: Partial<T>[]
): T {
  const targetRecord = target as Record<string, unknown>;
  for (const source of sources) {
    if (source) {
      const sourceRecord = source as Record<string, unknown>;
      for (const key in source) {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
          const value = sourceRecord[key];
          targetRecord[key] = isArray(value) ? [...value] : value;
        }
      }
    }
  }
  return target;
}

/** Create a Blob on the supported modern browser surface. */
export function createBlob(
  parts: BlobPart[],
  properties?: BlobPropertyBag
): Blob {
  if (typeof Blob === 'undefined') {
    throw createLocalSpaceError(
      'BLOB_UNSUPPORTED',
      'Blob constructor not supported'
    );
  }
  try {
    return new Blob(parts, properties);
  } catch (error: unknown) {
    if (!(error instanceof Error) || error.name !== 'TypeError') {
      throw error;
    }
    throw createLocalSpaceError(
      'BLOB_UNSUPPORTED',
      'Blob constructor not supported'
    );
  }
}

const mapSizeGetter = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const mapForEach = Map.prototype.forEach;

const isMapInstance = (value: unknown): value is Map<unknown, unknown> => {
  try {
    // Check the internal Map slot across realms without consulting user
    // properties such as Symbol.toStringTag or an overridden forEach.
    mapSizeGetter.call(value);
    return true;
  } catch {
    return false;
  }
};

/**
 * Normalize batch inputs (array/map/object) into a flat list of key/value pairs
 */
export function normalizeBatchEntries<T>(
  items: BatchItems<T>
): KeyValuePair<T>[] {
  if (Array.isArray(items)) {
    return items.map(({ key, value }) => ({ key: normalizeKey(key), value }));
  }

  if (isMapInstance(items)) {
    const normalized: KeyValuePair<T>[] = [];
    mapForEach.call(items, (value: unknown, key: unknown) => {
      normalized.push({ key: normalizeKey(key), value: value as T });
    });
    return normalized;
  }

  const normalized: KeyValuePair<T>[] = [];
  for (const key of Object.keys(items)) {
    normalized.push({ key: normalizeKey(key), value: items[key] });
  }
  return normalized;
}

/**
 * Split an array into chunks respecting the provided size.
 */
export function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length === 0) {
    return [];
  }
  if (!Number.isFinite(size) || size <= 0 || size >= items.length) {
    return [items];
  }

  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}
