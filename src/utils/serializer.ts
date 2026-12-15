import { createBlob } from './helpers.js';
import type { Serializer } from '../types.js';
import { createLocalSpaceError } from '../errors.js';
import {
  copyBufferSourceBytes,
  getStorageBinaryTag,
  isBlobValue,
  readBlobValue,
} from './binary-brand.js';

const BASE_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE_CHARS.length; i++) {
  BASE64_LOOKUP[BASE_CHARS.charCodeAt(i)] = i;
}

const BLOB_TYPE_PREFIX = '~~local_forage_type~';

const SERIALIZED_MARKER = '__lfsc__:';
const SERIALIZED_MARKER_LENGTH = SERIALIZED_MARKER.length;
const PORTABLE_CODEC_MARKER = '__lsv__:';
const PORTABLE_CODEC_VERSION = 1;
const PORTABLE_CODEC_PREFIX =
  PORTABLE_CODEC_MARKER + PORTABLE_CODEC_VERSION + ':';

// Type markers
const TYPE_ARRAYBUFFER = 'arbf';
const TYPE_BLOB = 'blob';
const TYPE_INT8ARRAY = 'si08';
const TYPE_UINT8ARRAY = 'ui08';
const TYPE_UINT8CLAMPEDARRAY = 'uic8';
const TYPE_INT16ARRAY = 'si16';
const TYPE_INT32ARRAY = 'si32';
const TYPE_UINT16ARRAY = 'ur16';
const TYPE_UINT32ARRAY = 'ui32';
const TYPE_FLOAT32ARRAY = 'fl32';
const TYPE_FLOAT64ARRAY = 'fl64';
const TYPE_BIGINT64ARRAY = 'bi64';
const TYPE_BIGUINT64ARRAY = 'bu64';
const TYPE_SERIALIZED_MARKER_LENGTH =
  SERIALIZED_MARKER_LENGTH + TYPE_ARRAYBUFFER.length;

const getGlobalScope = (): typeof globalThis => {
  if (typeof globalThis !== 'undefined') {
    return globalThis;
  }
  if (typeof window !== 'undefined') {
    return window;
  }
  if (typeof global !== 'undefined') {
    return global;
  }
  if (typeof self !== 'undefined') {
    return self;
  }
  return {} as typeof globalThis;
};

export function isCanonicalBase64(value: string): boolean {
  const len = value.length;
  if (len % 4 !== 0) {
    return false;
  }
  if (len === 0) {
    return true;
  }
  let padding = 0;
  if (value.charCodeAt(len - 1) === 61 /* '=' */) {
    padding = 1;
    if (value.charCodeAt(len - 2) === 61 /* '=' */) {
      padding = 2;
    }
  }
  const dataEnd = len - padding;
  for (let i = 0; i < dataEnd; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128 || BASE64_LOOKUP[code] === 255) {
      return false;
    }
  }
  if (padding === 2) {
    const c2 = BASE64_LOOKUP[value.charCodeAt(len - 3)];
    if ((c2 & 0x0f) !== 0) {
      return false;
    }
  } else if (padding === 1) {
    const c3 = BASE64_LOOKUP[value.charCodeAt(len - 2)];
    if ((c3 & 0x03) !== 0) {
      return false;
    }
  }
  return true;
}

function decodeBase64Char(str: string, index: number): number {
  if (index >= str.length) return 0;
  const code = str.charCodeAt(index);
  if (code >= 128) return 0;
  const value = BASE64_LOOKUP[code];
  return value === 255 ? 0 : value;
}

function stringToBuffer(serializedString: string): ArrayBuffer {
  const scope = getGlobalScope();
  const len = serializedString.length;
  if (len === 0) {
    return new scope.ArrayBuffer(0);
  }
  let actualLength = Math.floor(len * 0.75);
  if (serializedString[len - 1] === '=') {
    actualLength--;
    if (len >= 2 && serializedString[len - 2] === '=') {
      actualLength--;
    }
  }
  if (actualLength < 0) {
    actualLength = 0;
  }

  const buffer = new scope.ArrayBuffer(actualLength);
  const bytes = new scope.Uint8Array(buffer);
  let p = 0;

  for (let i = 0; i < len && p < actualLength; i += 4) {
    const encoded1 = decodeBase64Char(serializedString, i);
    const encoded2 = decodeBase64Char(serializedString, i + 1);
    const encoded3 = decodeBase64Char(serializedString, i + 2);
    const encoded4 = decodeBase64Char(serializedString, i + 3);

    bytes[p++] = (encoded1 << 2) | (encoded2 >> 4);
    if (p < actualLength) {
      bytes[p++] = ((encoded2 & 15) << 4) | (encoded3 >> 2);
    }
    if (p < actualLength) {
      bytes[p++] = ((encoded3 & 3) << 6) | (encoded4 & 63);
    }
  }
  return buffer;
}

function bufferToString(buffer: ArrayBuffer): string {
  const scope = getGlobalScope();
  const bytes = new scope.Uint8Array(buffer);
  const len = bytes.length;
  if (len === 0) {
    return '';
  }

  const chunks: string[] = [];
  const chunkSize = 3072; // multiple of 3
  for (let start = 0; start < len; start += chunkSize) {
    const end = Math.min(start + chunkSize, len);
    let part = '';
    for (let i = start; i < end; i += 3) {
      const b0 = bytes[i];
      const b1 = i + 1 < len ? bytes[i + 1] : 0;
      const b2 = i + 2 < len ? bytes[i + 2] : 0;
      part +=
        BASE_CHARS[b0 >> 2] +
        BASE_CHARS[((b0 & 3) << 4) | (b1 >> 4)] +
        BASE_CHARS[((b1 & 15) << 2) | (b2 >> 6)] +
        BASE_CHARS[b2 & 63];
    }
    chunks.push(part);
  }

  let base64String = chunks.join('');
  if (len % 3 === 2) {
    base64String = base64String.slice(0, -1) + '=';
  } else if (len % 3 === 1) {
    base64String = base64String.slice(0, -2) + '==';
  }

  return base64String;
}

const typedArrayTagMap: Record<string, string> = {
  '[object Int8Array]': TYPE_INT8ARRAY,
  '[object Uint8Array]': TYPE_UINT8ARRAY,
  '[object Uint8ClampedArray]': TYPE_UINT8CLAMPEDARRAY,
  '[object Int16Array]': TYPE_INT16ARRAY,
  '[object Uint16Array]': TYPE_UINT16ARRAY,
  '[object Int32Array]': TYPE_INT32ARRAY,
  '[object Uint32Array]': TYPE_UINT32ARRAY,
  '[object Float32Array]': TYPE_FLOAT32ARRAY,
  '[object Float64Array]': TYPE_FLOAT64ARRAY,
  '[object BigInt64Array]': TYPE_BIGINT64ARRAY,
  '[object BigUint64Array]': TYPE_BIGUINT64ARRAY,
};

type PortableNode =
  | null
  | boolean
  | number
  | string
  | ['a', PortableNode[]]
  | ['o', Array<[string, PortableNode]>]
  | ['b', string, string];

const encodePortableNode = (
  value: unknown,
  ancestors: WeakSet<object>
): PortableNode | undefined => {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    return Object.is(value, -0) ? 0 : value;
  }

  const binaryTag = getStorageBinaryTag(value);
  if (binaryTag) {
    const type =
      binaryTag === '[object ArrayBuffer]'
        ? TYPE_ARRAYBUFFER
        : typedArrayTagMap[binaryTag];
    const bytes = copyBufferSourceBytes(value);
    if (!type || !bytes) {
      throw createLocalSpaceError(
        'SERIALIZATION_FAILED',
        'Failed to encode nested binary value.',
        { valueType: binaryTag }
      );
    }
    return ['b', type, bufferToString(bytes.buffer as ArrayBuffer)];
  }

  if (!value || typeof value !== 'object') {
    return undefined;
  }
  if (ancestors.has(value)) {
    return undefined;
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: PortableNode[] = [];
      for (const item of value) {
        const encoded = encodePortableNode(item, ancestors);
        if (encoded === undefined) return undefined;
        items.push(encoded);
      }
      return ['a', items];
    }

    const prototype = Object.getPrototypeOf(value);
    if (
      prototype !== Object.prototype &&
      (prototype === null || Object.getPrototypeOf(prototype) !== null)
    ) {
      return undefined;
    }

    const entries: Array<[string, PortableNode]> = [];
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) return undefined;
      const encoded = encodePortableNode(descriptor.value, ancestors);
      if (encoded === undefined) return undefined;
      entries.push([key, encoded]);
    }
    return ['o', entries];
  } finally {
    ancestors.delete(value);
  }
};

const decodeBinaryBuffer = (
  type: string,
  buffer: ArrayBuffer,
  blobType?: string
): unknown => {
  const scope = getGlobalScope();
  switch (type) {
    case TYPE_ARRAYBUFFER:
      return buffer;
    case TYPE_BLOB:
      return createBlob([buffer], { type: blobType });
    case TYPE_INT8ARRAY:
      return new scope.Int8Array(buffer);
    case TYPE_UINT8ARRAY:
      return new scope.Uint8Array(buffer);
    case TYPE_UINT8CLAMPEDARRAY:
      return new scope.Uint8ClampedArray(buffer);
    case TYPE_INT16ARRAY:
      return new scope.Int16Array(buffer);
    case TYPE_UINT16ARRAY:
      return new scope.Uint16Array(buffer);
    case TYPE_INT32ARRAY:
      return new scope.Int32Array(buffer);
    case TYPE_UINT32ARRAY:
      return new scope.Uint32Array(buffer);
    case TYPE_FLOAT32ARRAY:
      return new scope.Float32Array(buffer);
    case TYPE_FLOAT64ARRAY:
      return new scope.Float64Array(buffer);
    case TYPE_BIGINT64ARRAY:
      if (typeof scope.BigInt64Array !== 'undefined') {
        return new scope.BigInt64Array(buffer);
      }
      break;
    case TYPE_BIGUINT64ARRAY:
      if (typeof scope.BigUint64Array !== 'undefined') {
        return new scope.BigUint64Array(buffer);
      }
      break;
  }
  if (type === TYPE_BIGINT64ARRAY || type === TYPE_BIGUINT64ARRAY) {
    throw createLocalSpaceError(
      'DESERIALIZATION_FAILED',
      `${type === TYPE_BIGINT64ARRAY ? 'BigInt64Array' : 'BigUint64Array'} is not supported in this environment`,
      { operation: 'deserialize', type }
    );
  }
  throw createLocalSpaceError(
    'DESERIALIZATION_FAILED',
    'Unknown type: ' + type,
    { operation: 'deserialize', type }
  );
};

const decodePortableBinary = (type: string, data: string): unknown => {
  if (type === TYPE_BLOB) {
    throw createLocalSpaceError(
      'DESERIALIZATION_FAILED',
      'Blob is not a supported nested binary type.',
      { operation: 'deserialize', type }
    );
  }
  if (!isCanonicalBase64(data)) {
    throw createLocalSpaceError(
      'DESERIALIZATION_FAILED',
      'Nested binary data is not canonical base64.',
      { operation: 'deserialize', type }
    );
  }
  const buffer = stringToBuffer(data);

  return decodeBinaryBuffer(type, buffer);
};

const decodePortableNode = (node: unknown): unknown => {
  if (node === null || typeof node === 'string' || typeof node === 'boolean') {
    return node;
  }
  if (typeof node === 'number') {
    if (!Number.isFinite(node)) {
      throw createLocalSpaceError(
        'DESERIALIZATION_FAILED',
        'Portable value numbers must be finite.'
      );
    }
    return Object.is(node, -0) ? 0 : node;
  }
  if (!Array.isArray(node)) {
    throw createLocalSpaceError(
      'DESERIALIZATION_FAILED',
      'Portable value node has an invalid shape.'
    );
  }

  const kind = node[0];
  if (kind === 'a' && node.length === 2 && Array.isArray(node[1])) {
    return node[1].map((item) => decodePortableNode(item));
  }
  if (kind === 'o' && node.length === 2 && Array.isArray(node[1])) {
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const entry of node[1]) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        seen.has(entry[0])
      ) {
        throw createLocalSpaceError(
          'DESERIALIZATION_FAILED',
          'Portable object entry has an invalid shape.'
        );
      }
      seen.add(entry[0]);
      Object.defineProperty(result, entry[0], {
        configurable: true,
        enumerable: true,
        writable: true,
        value: decodePortableNode(entry[1]),
      });
    }
    return result;
  }
  if (
    kind === 'b' &&
    node.length === 3 &&
    typeof node[1] === 'string' &&
    typeof node[2] === 'string'
  ) {
    return decodePortableBinary(node[1], node[2]);
  }

  throw createLocalSpaceError(
    'DESERIALIZATION_FAILED',
    'Portable value node has an invalid discriminator.'
  );
};

async function serialize(value: unknown): Promise<string> {
  const valueType = getStorageBinaryTag(value);

  if (valueType === '[object ArrayBuffer]') {
    const bytes = copyBufferSourceBytes(value);
    if (!bytes) {
      throw createLocalSpaceError(
        'SERIALIZATION_FAILED',
        'Failed to serialize detached ArrayBuffer.'
      );
    }
    return (
      SERIALIZED_MARKER +
      TYPE_ARRAYBUFFER +
      bufferToString(bytes.buffer as ArrayBuffer)
    );
  }

  if (ArrayBuffer.isView(value)) {
    const marker = valueType ? typedArrayTagMap[valueType] : undefined;
    if (!marker) {
      throw createLocalSpaceError(
        'SERIALIZATION_FAILED',
        'Failed to get type for BinaryArray',
        { valueType }
      );
    }

    const bytes = copyBufferSourceBytes(value);
    if (!bytes) {
      throw createLocalSpaceError(
        'SERIALIZATION_FAILED',
        'Failed to serialize detached BinaryArray.',
        { valueType }
      );
    }

    return (
      SERIALIZED_MARKER + marker + bufferToString(bytes.buffer as ArrayBuffer)
    );
  }

  if (isBlobValue(value)) {
    const blob = await readBlobValue(value);
    const str =
      BLOB_TYPE_PREFIX + blob.type + '~' + bufferToString(blob.buffer);
    return SERIALIZED_MARKER + TYPE_BLOB + str;
  }

  // Failures propagate without logging the value: it may be plaintext that an
  // encryption plugin was about to protect.
  let containsNestedBinary = false;
  const json = JSON.stringify(value, (_key, nestedValue) => {
    if (getStorageBinaryTag(nestedValue)) {
      containsNestedBinary = true;
      return null;
    }
    return nestedValue;
  });
  if (!containsNestedBinary) {
    return json;
  }
  const portable = encodePortableNode(value, new WeakSet());
  if (portable === undefined) {
    throw createLocalSpaceError(
      'SERIALIZATION_FAILED',
      'Failed to encode a nested binary value.'
    );
  }
  return PORTABLE_CODEC_PREFIX + JSON.stringify(portable);
}

function deserialize(value: string): unknown {
  if (
    value.substring(0, PORTABLE_CODEC_MARKER.length) === PORTABLE_CODEC_MARKER
  ) {
    if (
      value.substring(0, PORTABLE_CODEC_PREFIX.length) !== PORTABLE_CODEC_PREFIX
    ) {
      const version = value
        .substring(PORTABLE_CODEC_MARKER.length)
        .split(':', 1)[0];
      throw createLocalSpaceError(
        'DESERIALIZATION_FAILED',
        'Unsupported LocalSpace portable value version.',
        {
          operation: 'deserialize',
          valueVersion: version,
          supportedValueVersions: [PORTABLE_CODEC_VERSION],
        }
      );
    }
    try {
      return decodePortableNode(
        JSON.parse(value.substring(PORTABLE_CODEC_PREFIX.length))
      );
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'DESERIALIZATION_FAILED'
      ) {
        throw error;
      }
      throw createLocalSpaceError(
        'DESERIALIZATION_FAILED',
        'Invalid LocalSpace portable value payload.',
        { operation: 'deserialize' }
      );
    }
  }

  // If not specially serialized, parse as JSON
  if (value.substring(0, SERIALIZED_MARKER_LENGTH) !== SERIALIZED_MARKER) {
    return JSON.parse(value);
  }

  const serializedString = value.substring(TYPE_SERIALIZED_MARKER_LENGTH);
  const type = value.substring(
    SERIALIZED_MARKER_LENGTH,
    TYPE_SERIALIZED_MARKER_LENGTH
  );

  let blobType: string | undefined;
  let actualSerializedString = serializedString;

  // MIME types can contain a tilde. Base64 cannot, so the final tilde
  // separates the type from the bytes, including for an empty payload.
  if (type === TYPE_BLOB && serializedString.startsWith(BLOB_TYPE_PREFIX)) {
    const end = serializedString.lastIndexOf('~');
    if (end >= BLOB_TYPE_PREFIX.length) {
      blobType = serializedString.slice(BLOB_TYPE_PREFIX.length, end);
      actualSerializedString = serializedString.slice(end + 1);
    }
  }

  const buffer = stringToBuffer(actualSerializedString);

  return decodeBinaryBuffer(type, buffer, blobType);
}

const localspaceSerializer: Serializer = {
  serialize,
  deserialize,
  stringToBuffer,
  bufferToString,
};

export default localspaceSerializer;
