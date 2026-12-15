import type {
  LocalSpacePlugin,
  PluginContext,
  BatchItems,
  BatchResponse,
} from '../types.js';
import { normalizeBatchEntries } from '../utils/helpers.js';
import { createLocalSpaceError, toLocalSpaceError } from '../errors.js';
import serializer, { isCanonicalBase64 as isValidCanonicalBase64 } from '../utils/serializer.js';
import {
  createPluginEnvelope,
  hasExactPayloadFields,
  hasOwnPayloadField,
  readOwnPayloadField,
  readPluginEnvelope,
  type PluginEnvelopeV1,
} from '../core/plugin-envelope.js';
import {
  hasPluginInternalOperation,
  markBuiltInStorageTransformPlugin,
  TTL_BACKGROUND_CLEANUP_OPERATION,
} from '../core/plugin-capabilities.js';
import {
  copyBufferSourceBytes,
  copyUint8ArrayBytes,
  isArrayBufferValue,
} from '../utils/binary-brand.js';

type BinarySource = ArrayBuffer | ArrayBufferView;

type CryptoKeyLike = {
  readonly type: string;
  readonly extractable?: boolean;
  readonly algorithm: { readonly name?: string };
  readonly usages: readonly string[];
};

type SubtleCryptoLike = {
  importKey(...args: any[]): Promise<any>;
  deriveKey(...args: any[]): Promise<any>;
  encrypt(...args: any[]): Promise<ArrayBuffer>;
  decrypt(...args: any[]): Promise<ArrayBuffer>;
};

type EncryptionKeySource =
  | {
      /** Pre-shared CryptoKey (usage checked per operation) or raw key material */
      key: CryptoKeyLike | ArrayBuffer | string;
      keyDerivation?: never;
    }
  | {
      key?: never;
      /** Derive a key using PBKDF2 */
      keyDerivation: {
        passphrase: string | ArrayBuffer;
        salt: string | ArrayBuffer;
        iterations?: number;
        hash?: string;
        length?: number;
      };
    };

interface EncryptionKeyOptions {
  key?: CryptoKeyLike | ArrayBuffer | string;
  keyDerivation?: {
    passphrase: string | ArrayBuffer;
    salt: string | ArrayBuffer;
    iterations?: number;
    hash?: string;
    length?: number;
  };
  /** Provide a custom SubtleCrypto implementation (e.g., from node:crypto) */
  subtle?: SubtleCryptoLike;
}

export type EncryptionAlgorithm = {
  name: 'AES-GCM';
  additionalData?: BinarySource;
  tagLength?: number;
};

export type EncryptionPluginOptions = EncryptionKeySource & {
  /** Provide a custom SubtleCrypto implementation (e.g., from node:crypto) */
  subtle?: SubtleCryptoLike;
  /** AES-GCM parameters. The writer always supplies a fresh IV. */
  algorithm?: EncryptionAlgorithm;
  /** IV length in bytes (default 12) */
  ivLength?: number;
  /** Custom IV generator */
  ivGenerator?: () => Uint8Array;
  /** Custom secure random filler, useful for non-standard runtimes */
  randomSource?: (buffer: Uint8Array) => Uint8Array;
  /**
   * Return stored values that are not encrypted payloads unchanged instead of
   * rejecting them. Enable only while migrating existing plaintext data: an
   * unencrypted value is not authenticated and may have been written by anyone
   * with storage access.
   */
  allowPlaintext?: boolean;
  /**
   * Authenticate each ciphertext against its database name, store name, and
   * key (as AES-GCM additional data), so a payload copied to another key or
   * store fails to decrypt.
   * - `true`: writes bound ciphertexts while keeping existing unbound values
   *   readable until rewritten (for rolling migration from 3.0.0 / 2.1.x).
   * - `'strict'`: writes bound ciphertexts and rejects unbound ciphertexts
   *   without fallback.
   */
  bindStorageKey?: boolean | 'strict';
};

export type LegacyEncryptionMigrationAlgorithm =
  | { name: 'AES-CBC' }
  | {
      name: 'AES-CTR';
      /** The exact counter used by the legacy writer. */
      counter: BinarySource;
      /** The exact counter length used by the legacy writer. */
      length: number;
    };

export type LegacyEncryptionMigrationOptions = EncryptionKeySource & {
  /** Provide a custom SubtleCrypto implementation (e.g., from node:crypto) */
  subtle?: SubtleCryptoLike;
  /** Legacy read algorithm. This API never encrypts new values. */
  algorithm: LegacyEncryptionMigrationAlgorithm;
  /** Return stored values that are not encrypted payloads unchanged. */
  allowPlaintext?: boolean;
};

type EncryptedPayloadBody = {
  algorithm: string;
  iv: string;
  data: string;
};

type VersionedEncryptedPayload = PluginEnvelopeV1<EncryptedPayloadBody>;

const AES_GCM = 'AES-GCM';
const AES_CBC = 'AES-CBC';
const AES_CTR = 'AES-CTR';
const SUPPORTED_AES_ALGORITHMS = new Set([AES_GCM, AES_CBC, AES_CTR]);
const AES_KEY_LENGTHS = new Set([16, 24, 32]);

const isCanonicalBase64 = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  isValidCanonicalBase64(value);

const copyArrayBuffer = (buffer: ArrayBuffer): ArrayBuffer => {
  const bytes = copyBufferSourceBytes(buffer);
  if (!bytes) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'Encryption binary key material must be an attached ArrayBuffer.'
    );
  }
  return bytes.buffer as ArrayBuffer;
};

const toArrayBuffer = (value: string | ArrayBuffer): ArrayBuffer => {
  if (typeof value !== 'string') {
    return value;
  }
  return new TextEncoder().encode(value).buffer as ArrayBuffer;
};

const isCryptoKey = (value: unknown): value is CryptoKeyLike => {
  if (!value || typeof value !== 'object') {
    return false;
  }

  if (typeof CryptoKey !== 'undefined' && value instanceof CryptoKey) {
    return true;
  }

  const candidate = value as Partial<CryptoKeyLike>;
  return (
    typeof candidate.type === 'string' &&
    !!candidate.algorithm &&
    Array.isArray(candidate.usages)
  );
};

const validateRawKey = (value: string | ArrayBuffer): void => {
  const byteLength = toArrayBuffer(value).byteLength;
  if (!AES_KEY_LENGTHS.has(byteLength)) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'AES key material must be 16, 24, or 32 bytes.',
      { keyByteLength: byteLength }
    );
  }
};

const validateCryptoKey = (
  key: CryptoKeyLike,
  expectedAlgorithmName: string,
  requiredUsages: string[]
): CryptoKeyLike => {
  const keyAlgorithmName = key.algorithm?.name;
  if (key.type !== 'secret' || keyAlgorithmName !== expectedAlgorithmName) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      `Encryption key must be a secret ${expectedAlgorithmName} CryptoKey.`,
      { keyType: key.type, keyAlgorithm: keyAlgorithmName }
    );
  }

  const usages = new Set(key.usages);
  if (requiredUsages.some((usage) => !usages.has(usage))) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      `Encryption CryptoKey must allow ${requiredUsages.join(' and ')} usage.`,
      { keyUsages: [...key.usages], requiredKeyUsages: requiredUsages }
    );
  }

  return key;
};

const ensureCrypto = (): {
  subtle?: SubtleCryptoLike;
  getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
} => {
  if (typeof globalThis !== 'undefined' && globalThis.crypto) {
    return globalThis.crypto;
  }
  if (
    typeof self !== 'undefined' &&
    (self as unknown as { crypto?: Crypto }).crypto
  ) {
    return (self as unknown as { crypto: Crypto }).crypto;
  }
  throw createLocalSpaceError(
    'UNSUPPORTED_OPERATION',
    'Secure crypto APIs are not available in this environment.'
  );
};

const resolveSubtle = (options: EncryptionKeyOptions): SubtleCryptoLike => {
  if (options.subtle) {
    return options.subtle;
  }
  const crypto = ensureCrypto();
  if (!crypto.subtle) {
    throw createLocalSpaceError(
      'UNSUPPORTED_OPERATION',
      'SubtleCrypto is not available in this runtime.'
    );
  }
  return crypto.subtle;
};

type SnapshottedRandomConfig = {
  ivGenerator?: () => Uint8Array;
  randomSource?: (buffer: Uint8Array) => Uint8Array;
};

const fillRandom = (
  length: number,
  options: SnapshottedRandomConfig
): Uint8Array => {
  let generated: unknown;
  if (options.ivGenerator) {
    generated = options.ivGenerator();
  } else if (options.randomSource) {
    generated = options.randomSource(new Uint8Array(length));
  } else {
    const crypto = ensureCrypto();
    if (typeof crypto.getRandomValues !== 'function') {
      throw createLocalSpaceError(
        'UNSUPPORTED_OPERATION',
        'A secure random source is required for IV generation.'
      );
    }
    generated = crypto.getRandomValues(new Uint8Array(length));
  }

  const copy = copyUint8ArrayBytes(generated);
  if (!copy) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'Encryption IV source must return Uint8Array.'
    );
  }
  if (copy.byteLength !== length) {
    throw createLocalSpaceError(
      'INVALID_ARGUMENT',
      `Encryption IV source must return ${length} bytes.`,
      { expectedIvLength: length, actualIvLength: copy.byteLength }
    );
  }
  return copy;
};

type SnapshottedKeyMaterial = {
  cryptoKey?: CryptoKeyLike;
  rawKey?: string | ArrayBuffer;
  keyDerivation?: {
    passphrase: string | ArrayBuffer;
    salt: string | ArrayBuffer;
    iterations: number;
    hash: string;
    length: number;
  };
};

const wipeBuffer = (value: string | ArrayBuffer | undefined): void => {
  // A custom SubtleCrypto implementation may transfer its input buffer.
  // Detached buffers have zero byteLength and cannot be viewed.
  if (value && typeof value !== 'string' && value.byteLength > 0) {
    new Uint8Array(value).fill(0);
  }
};

const wipeKeyMaterial = (material: SnapshottedKeyMaterial): void => {
  wipeBuffer(material.rawKey);
  material.rawKey = undefined;
  if (material.keyDerivation) {
    wipeBuffer(material.keyDerivation.passphrase);
    wipeBuffer(material.keyDerivation.salt);
    material.keyDerivation = undefined;
  }
};

const importKey = async (
  material: SnapshottedKeyMaterial,
  subtle: SubtleCryptoLike,
  algorithmName: string,
  importedUsages: string[]
): Promise<CryptoKeyLike> => {
  if (material.cryptoKey) {
    return validateCryptoKey(material.cryptoKey, algorithmName, []);
  }

  if (material.rawKey !== undefined) {
    validateRawKey(material.rawKey);
    const imported = await subtle.importKey(
      'raw',
      toArrayBuffer(material.rawKey),
      { name: algorithmName },
      false,
      importedUsages
    );
    return validateCryptoKey(imported, algorithmName, importedUsages);
  }

  const derivation = material.keyDerivation;
  if (!derivation) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'Encryption plugin requires either `key` or `keyDerivation`.'
    );
  }

  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(derivation.passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  const derived = await subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(derivation.salt),
      iterations: derivation.iterations,
      hash: derivation.hash,
    },
    baseKey,
    {
      name: algorithmName,
      length: derivation.length,
    },
    false,
    importedUsages
  );
  return validateCryptoKey(derived, algorithmName, importedUsages);
};

const validateEncryptedPayload = (
  value: unknown,
  expectedFields: readonly string[]
): EncryptedPayloadBody => {
  const algorithm =
    value && typeof value === 'object'
      ? readOwnPayloadField(value, 'algorithm')
      : undefined;
  const iv =
    value && typeof value === 'object'
      ? readOwnPayloadField(value, 'iv')
      : undefined;
  const data =
    value && typeof value === 'object'
      ? readOwnPayloadField(value, 'data')
      : undefined;
  if (
    !hasExactPayloadFields(value, expectedFields) ||
    typeof algorithm !== 'string' ||
    !SUPPORTED_AES_ALGORITHMS.has(algorithm) ||
    !isCanonicalBase64(iv) ||
    !isCanonicalBase64(data)
  ) {
    throw createLocalSpaceError(
      'DESERIALIZATION_FAILED',
      'Failed to decrypt payload: invalid or unsupported encrypted payload.',
      { payloadAlgorithm: algorithm }
    );
  }

  return { algorithm, iv, data };
};

const parseEncryptedPayload = (value: unknown): EncryptedPayloadBody | null => {
  const envelope = readPluginEnvelope<unknown>(value, 'encryption');
  if (envelope.matched) {
    return validateEncryptedPayload(envelope.payload, [
      'algorithm',
      'iv',
      'data',
    ]);
  }

  if (
    !value ||
    typeof value !== 'object' ||
    readOwnPayloadField(value, '__ls_encrypted') !== true
  ) {
    return null;
  }

  const hasLegacyPayloadFields = ['algorithm', 'iv', 'data'].some((field) =>
    hasOwnPayloadField(value, field)
  );
  if (!hasLegacyPayloadFields) {
    return null;
  }

  return validateEncryptedPayload(value, [
    '__ls_encrypted',
    'algorithm',
    'iv',
    'data',
  ]);
};

type EncryptionPluginMode = 'gcm' | 'legacy-migration';

const validateAndSnapshotKeyOptions = (
  options: EncryptionKeyOptions
): SnapshottedKeyMaterial => {
  if (options.key !== undefined && options.keyDerivation !== undefined) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'Encryption configuration must provide exactly one of `key` or `keyDerivation`.',
      {
        configKey: 'key',
        conflictingConfigKey: 'keyDerivation',
        reason: 'ambiguous-key-source',
      }
    );
  }
  if (options.key === undefined && !options.keyDerivation) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'Encryption plugin requires either `key` or `keyDerivation`.'
    );
  }

  if (options.key !== undefined) {
    if (isCryptoKey(options.key)) {
      return { cryptoKey: options.key };
    }
    if (typeof options.key === 'string') {
      return { rawKey: options.key };
    }
    return { rawKey: copyArrayBuffer(options.key) };
  }

  const derivation = options.keyDerivation!;
  if (
    typeof derivation.passphrase !== 'string' &&
    !isArrayBufferValue(derivation.passphrase)
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'PBKDF2 passphrase must be a string or ArrayBuffer.',
      { configKey: 'keyDerivation.passphrase' }
    );
  }
  if (
    typeof derivation.salt !== 'string' &&
    !isArrayBufferValue(derivation.salt)
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'PBKDF2 salt must be a string or ArrayBuffer.',
      { configKey: 'keyDerivation.salt' }
    );
  }
  const saltBytes =
    typeof derivation.salt === 'string'
      ? new TextEncoder().encode(derivation.salt).byteLength
      : derivation.salt.byteLength;
  if (saltBytes === 0) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'PBKDF2 salt must not be empty.',
      { configKey: 'keyDerivation.salt' }
    );
  }
  const iterations = derivation.iterations ?? 150000;
  const length = derivation.length ?? 256;
  const hash = derivation.hash ?? 'SHA-256';
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'PBKDF2 iterations must be a positive integer.',
      { iterations }
    );
  }
  if (![128, 192, 256].includes(length)) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'Derived AES key length must be 128, 192, or 256 bits.',
      { keyLength: length }
    );
  }
  if (typeof hash !== 'string' || hash.length === 0) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'PBKDF2 hash must be a non-empty string.',
      { configKey: 'keyDerivation.hash' }
    );
  }

  return {
    keyDerivation: {
      passphrase:
        typeof derivation.passphrase === 'string'
          ? derivation.passphrase
          : copyArrayBuffer(derivation.passphrase),
      salt:
        typeof derivation.salt === 'string'
          ? derivation.salt
          : copyArrayBuffer(derivation.salt),
      iterations,
      hash,
      length,
    },
  };
};

const copyCounter = (value: unknown): Uint8Array<ArrayBuffer> => {
  const source = copyBufferSourceBytes(value);
  if (!source) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'AES-CTR migration counter must be a BufferSource.'
    );
  }

  if (source.byteLength !== 16) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'AES-CTR migration counter must contain exactly 16 bytes.',
      { counterByteLength: source.byteLength }
    );
  }
  const copy = new Uint8Array(new ArrayBuffer(16));
  copy.set(source);
  return copy;
};

const createEncryptionPlugin = (
  options: EncryptionPluginOptions | LegacyEncryptionMigrationOptions,
  mode: EncryptionPluginMode
): LocalSpacePlugin => {
  const rawAlgorithm = (options as { algorithm?: unknown }).algorithm;
  const configuredAlgorithm =
    rawAlgorithm && typeof rawAlgorithm === 'object'
      ? (rawAlgorithm as { name?: unknown })
      : undefined;
  const configuredAlgorithmName = configuredAlgorithm?.name;
  const algorithmName =
    mode === 'gcm'
      ? (configuredAlgorithmName ?? AES_GCM)
      : configuredAlgorithmName;

  if (
    mode === 'gcm' &&
    (algorithmName !== AES_GCM ||
      (rawAlgorithm !== undefined && !configuredAlgorithm))
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'encryptionPlugin supports only AES-GCM; use legacyEncryptionMigrationPlugin for AES-CBC or AES-CTR reads.',
      { algorithm: algorithmName }
    );
  }
  if (
    mode === 'legacy-migration' &&
    algorithmName !== AES_CBC &&
    algorithmName !== AES_CTR
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'legacyEncryptionMigrationPlugin requires AES-CBC or AES-CTR.',
      { algorithm: algorithmName }
    );
  }

  const normalOptions =
    mode === 'gcm' ? (options as EncryptionPluginOptions) : null;
  const legacyOptions =
    mode === 'legacy-migration'
      ? (options as LegacyEncryptionMigrationOptions)
      : null;
  const ivLength = normalOptions?.ivLength ?? 12;
  // Shorter AES-GCM IVs make random collisions, and with them key-stream
  // reuse, far more likely.
  if (mode === 'gcm' && (!Number.isInteger(ivLength) || ivLength < 12)) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'Encryption IV length must be an integer of at least 12 bytes.',
      { ivLength }
    );
  }
  if (
    mode === 'gcm' &&
    configuredAlgorithm &&
    'iv' in configuredAlgorithm &&
    (configuredAlgorithm as { iv?: unknown }).iv !== undefined
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'encryptionPlugin generates a fresh IV for every write; do not pass algorithm.iv.',
      { configKey: 'algorithm.iv' }
    );
  }

  // NIST SP 800-38D: tags shorter than 96 bits weaken authentication.
  const tagLength = normalOptions?.algorithm?.tagLength;
  if (
    tagLength !== undefined &&
    ![96, 104, 112, 120, 128].includes(tagLength)
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'AES-GCM tagLength must be 96, 104, 112, 120, or 128 bits.',
      { tagLength }
    );
  }

  const configuredAdditionalData =
    normalOptions?.algorithm?.additionalData !== undefined
      ? copyBufferSourceBytes(normalOptions.algorithm.additionalData)
      : undefined;
  if (
    normalOptions?.algorithm?.additionalData !== undefined &&
    !configuredAdditionalData
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'AES-GCM additionalData must be a BufferSource.',
      { configKey: 'algorithm.additionalData' }
    );
  }

  const snapshottedRandom: SnapshottedRandomConfig = {
    ivGenerator: normalOptions?.ivGenerator,
    randomSource: normalOptions?.randomSource,
  };

  let legacyCtrAlgorithm: {
    name: 'AES-CTR';
    counter: Uint8Array<ArrayBuffer>;
    length: number;
  } | null = null;
  if (algorithmName === AES_CTR) {
    const algorithm = legacyOptions?.algorithm;
    if (
      !algorithm ||
      algorithm.name !== AES_CTR ||
      !Number.isInteger(algorithm.length) ||
      algorithm.length < 1 ||
      algorithm.length > 128
    ) {
      throw createLocalSpaceError(
        'INVALID_CONFIG',
        'AES-CTR legacy reads require the original 16-byte counter and a length from 1 through 128.',
        { algorithm: AES_CTR }
      );
    }
    legacyCtrAlgorithm = {
      name: AES_CTR,
      counter: copyCounter(algorithm.counter),
      length: algorithm.length,
    };
  }

  const keyMaterial = validateAndSnapshotKeyOptions(options);
  const subtle = resolveSubtle(options);
  const importedUsages: string[] =
    mode === 'gcm' ? ['encrypt', 'decrypt'] : ['decrypt'];
  let keyPromise: Promise<CryptoKeyLike> | null = null;

  const ensureKey = async (requiredUsage: 'encrypt' | 'decrypt') => {
    if (!keyPromise) {
      const pending = importKey(
        keyMaterial,
        subtle,
        algorithmName as string,
        importedUsages
      )
        .then((imported) => {
          wipeKeyMaterial(keyMaterial);
          return imported;
        })
        .catch((error) => {
          if (keyPromise === pending) {
            keyPromise = null;
          }
          throw toLocalSpaceError(
            error,
            'INVALID_CONFIG',
            'Failed to initialize encryption key'
          );
        });
      keyPromise = pending;
    }
    const key = await keyPromise;
    return validateCryptoKey(key, algorithmName as string, [requiredUsage]);
  };

  const allowPlaintext =
    (options as { allowPlaintext?: unknown }).allowPlaintext === true;
  const readPayload = (
    value: unknown,
    itemKey?: string
  ): EncryptedPayloadBody | null => {
    const payload = parseEncryptedPayload(value);
    if (payload || value === null || value === undefined || allowPlaintext) {
      return payload;
    }
    throw createLocalSpaceError(
      'DESERIALIZATION_FAILED',
      'Stored value is not encrypted; enable allowPlaintext to read unencrypted data.',
      {
        reason: 'unencrypted-value',
        ...(itemKey ? { key: itemKey } : {}),
      }
    );
  };

  const rawBindStorageKey = normalOptions?.bindStorageKey;
  if (
    rawBindStorageKey !== undefined &&
    rawBindStorageKey !== true &&
    rawBindStorageKey !== false &&
    rawBindStorageKey !== 'strict'
  ) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'bindStorageKey must be a boolean or "strict".',
      { configKey: 'bindStorageKey' }
    );
  }
  const bindStorageKey =
    rawBindStorageKey === true || rawBindStorageKey === 'strict';
  const strictStorageKeyBinding = rawBindStorageKey === 'strict';
  if (bindStorageKey && configuredAdditionalData !== undefined) {
    throw createLocalSpaceError(
      'INVALID_CONFIG',
      'bindStorageKey derives AES-GCM additionalData; do not also set algorithm.additionalData.',
      { configKey: 'bindStorageKey', reason: 'conflicting-additional-data' }
    );
  }
  const storageKeyData = (
    key: string,
    context: PluginContext
  ): Uint8Array | undefined =>
    bindStorageKey
      ? new TextEncoder().encode(
          JSON.stringify([
            'localspace.encryption.v1',
            context.config.name ?? null,
            context.config.storeName ?? null,
            String(key),
          ])
        )
      : undefined;

  const encryptionAlgorithm = (
    iv: Uint8Array,
    additionalData?: Uint8Array
  ): {
    name: 'AES-GCM';
    iv: Uint8Array;
    tagLength?: number;
    additionalData?: Uint8Array;
  } => ({
    name: AES_GCM,
    iv,
    ...(tagLength !== undefined ? { tagLength } : {}),
    ...(additionalData
      ? { additionalData }
      : configuredAdditionalData
        ? { additionalData: configuredAdditionalData.slice() }
        : {}),
  });

  const serializeValue = async (
    value: unknown,
    itemKey?: string
  ): Promise<Uint8Array> => {
    try {
      const serialized = await serializer.serialize(value);
      if (typeof serialized !== 'string') {
        throw createLocalSpaceError(
          'SERIALIZATION_FAILED',
          'Encryption plugin cannot serialize this value.',
          itemKey ? { key: itemKey } : undefined
        );
      }
      return new TextEncoder().encode(serialized);
    } catch (error) {
      throw toLocalSpaceError(
        error,
        'SERIALIZATION_FAILED',
        itemKey
          ? `Failed to serialize encrypted payload for key "${itemKey}"`
          : 'Failed to serialize encrypted payload',
        itemKey ? { key: itemKey } : undefined
      );
    }
  };

  const encryptValue = async (
    value: unknown,
    itemKey?: string,
    additionalData?: Uint8Array
  ): Promise<VersionedEncryptedPayload> => {
    try {
      if (mode !== 'gcm' || !normalOptions) {
        throw createLocalSpaceError(
          'UNSUPPORTED_OPERATION',
          'The legacy encryption migration plugin is read-only; write migrated values through encryptionPlugin with AES-GCM.',
          { algorithm: algorithmName, operation: 'encrypt' }
        );
      }
      const cryptoKey = await ensureKey('encrypt');
      const payloadBytes = await serializeValue(value, itemKey);
      const iv = fillRandom(ivLength, snapshottedRandom);
      const encrypted = await subtle.encrypt(
        encryptionAlgorithm(iv, additionalData),
        cryptoKey,
        payloadBytes
      );

      return createPluginEnvelope('encryption', {
        algorithm: AES_GCM,
        iv: serializer.bufferToString(iv.slice().buffer as ArrayBuffer),
        data: serializer.bufferToString(encrypted),
      });
    } catch (error) {
      throw toLocalSpaceError(
        error,
        'OPERATION_FAILED',
        itemKey
          ? `Failed to encrypt payload for key "${itemKey}"`
          : 'Failed to encrypt payload',
        itemKey ? { key: itemKey } : undefined
      );
    }
  };

  const decryptValue = async <T>(
    payload: EncryptedPayloadBody,
    itemKey?: string,
    additionalData?: Uint8Array
  ): Promise<T> => {
    try {
      if (payload.algorithm !== algorithmName) {
        throw createLocalSpaceError(
          'INVALID_CONFIG',
          `Encrypted payload uses ${payload.algorithm}; configure a matching migration reader.`,
          {
            configuredAlgorithm: algorithmName,
            payloadAlgorithm: payload.algorithm,
          }
        );
      }
      const cryptoKey = await ensureKey('decrypt');
      const iv = new Uint8Array(serializer.stringToBuffer(payload.iv));
      const data = new Uint8Array(serializer.stringToBuffer(payload.data));
      let decryptAlgorithm: object;
      if (algorithmName === AES_CBC) {
        if (iv.byteLength !== 16) {
          throw createLocalSpaceError(
            'DESERIALIZATION_FAILED',
            'AES-CBC legacy payload IV must contain exactly 16 bytes.',
            { algorithm: AES_CBC, ivByteLength: iv.byteLength }
          );
        }
        decryptAlgorithm = { name: AES_CBC, iv };
      } else if (algorithmName === AES_CTR) {
        decryptAlgorithm = legacyCtrAlgorithm!;
      } else {
        decryptAlgorithm = encryptionAlgorithm(iv);
      }
      // Values written before bindStorageKey was enabled carry no additional
      // data; when bindStorageKey is `true` they remain readable until
      // rewritten. `'strict'` rejects unbound ciphertexts without fallback.
      const plainBuffer = additionalData
        ? strictStorageKeyBinding
          ? await subtle.decrypt(
              encryptionAlgorithm(iv, additionalData),
              cryptoKey,
              data
            )
          : await subtle
              .decrypt(encryptionAlgorithm(iv, additionalData), cryptoKey, data)
              .catch(() => subtle.decrypt(decryptAlgorithm, cryptoKey, data))
        : await subtle.decrypt(decryptAlgorithm, cryptoKey, data);
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(
        plainBuffer
      );
      return serializer.deserialize(decoded) as T;
    } catch (error) {
      throw toLocalSpaceError(
        error,
        'OPERATION_FAILED',
        itemKey
          ? `Failed to decrypt payload for key "${itemKey}"`
          : 'Failed to decrypt payload',
        itemKey ? { key: itemKey } : undefined
      );
    }
  };

  return {
    // Keep the same plugin identity so a migration reader cannot be combined
    // accidentally with the normal encryption transform on one instance.
    name: 'encryption',
    priority: 0,
    beforeSet: async <T>(
      key: string,
      value: T,
      context: PluginContext
    ): Promise<T> =>
      (await encryptValue(
        value,
        undefined,
        storageKeyData(key, context)
      )) as unknown as T,
    afterGet: async <T>(
      key: string,
      value: T | null,
      context: PluginContext
    ): Promise<T | null> => {
      const payload = readPayload(value, key);
      return payload
        ? decryptValue<T>(payload, undefined, storageKeyData(key, context))
        : value;
    },
    beforeSetItems: async <T>(
      entries: BatchItems<T>,
      context: PluginContext
    ): Promise<BatchItems<T>> =>
      Promise.all(
        normalizeBatchEntries(entries).map(async ({ key: itemKey, value }) => ({
          key: itemKey,
          value: (await encryptValue(
            value,
            itemKey,
            storageKeyData(itemKey, context)
          )) as unknown as T,
        }))
      ),
    afterGetItems: async <T>(
      entries: BatchResponse<T>,
      context: PluginContext
    ): Promise<BatchResponse<T>> => {
      const isBackgroundCleanup = hasPluginInternalOperation(
        context,
        TTL_BACKGROUND_CLEANUP_OPERATION
      );
      return Promise.all(
        entries.map(async ({ key: itemKey, value }) => {
          try {
            const payload = readPayload(value, itemKey);
            return payload
              ? {
                  key: itemKey,
                  value: await decryptValue<T>(
                    payload,
                    itemKey,
                    storageKeyData(itemKey, context)
                  ),
                }
              : { key: itemKey, value };
          } catch (error) {
            if (isBackgroundCleanup) {
              return { key: itemKey, value: null };
            }
            throw error;
          }
        })
      );
    },
  };
};

export const encryptionPlugin = (
  options: EncryptionPluginOptions
): LocalSpacePlugin =>
  markBuiltInStorageTransformPlugin(
    createEncryptionPlugin(options, 'gcm'),
    'encryption'
  );

/**
 * Explicit, read-only bridge for decrypting supported AES-CBC/AES-CTR payloads
 * before rewriting them through a separate AES-GCM instance.
 */
export const legacyEncryptionMigrationPlugin = (
  options: LegacyEncryptionMigrationOptions
): LocalSpacePlugin =>
  markBuiltInStorageTransformPlugin(
    createEncryptionPlugin(options, 'legacy-migration'),
    'encryption'
  );

export default encryptionPlugin;
