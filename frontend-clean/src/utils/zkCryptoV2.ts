/**
 * Zero-Knowledge Cryptography V2 - Production-Grade Implementation
 *
 * Key improvements over V1:
 * - HKDF-based key hierarchy (MasterKey → derived keys)
 * - Argon2id as primary KDF with Safari fallback
 * - AAD (Additional Authenticated Data) in AES-GCM
 * - Never encrypt directly with MasterKey
 *
 * Key Hierarchy:
 * MasterKey (32 bytes, from Argon2id)
 *   ├── MetadataKey = HKDF(MasterKey, "meta:v1")
 *   ├── ShareKey    = HKDF(MasterKey, "share:v1")
 *   └── FileKey     = HKDF(MasterKey, "file:{file_id}")
 *         ├── ChunkKey  = HKDF(FileKey, "chunk:{index}")
 *         └── ThumbKey  = HKDF(FileKey, "thumb:v1")
 */

import { gcm } from '@noble/ciphers/aes.js';
import { randomBytes } from '@noble/ciphers/utils.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

// ==================== Constants ====================

export const ZK_CONSTANTS_V2 = {
  // Version identifier for encrypted data
  VERSION: 0x02,

  // Key Derivation - Argon2id parameters
  ARGON2_MEMORY_DEFAULT: 65536,      // 64 MiB
  ARGON2_MEMORY_SAFARI_IOS: 32768,   // 32 MiB
  ARGON2_MEMORY_SAFARI_MACOS: 65536, // 64 MiB
  ARGON2_ITERATIONS: 3,
  ARGON2_PARALLELISM: 4,

  // PBKDF2 fallback (only with explicit user consent)
  PBKDF2_ITERATIONS: 600000,

  // Floors for KDF params read back from the server at login/unlock. A
  // compromised ZK service could otherwise send weak params, receive a cheap
  // hash and brute-force the password offline. Each floor is the weakest
  // value this client has ever registered with (16 MiB is the emergency
  // memory level; PBKDF2 has always used 600k).
  MIN_ARGON2_MEMORY: 16384,
  MIN_ARGON2_ITERATIONS: 2,
  MIN_PBKDF2_ITERATIONS: 600000,

  // Key lengths
  KEY_LENGTH: 32,        // 256 bits
  SALT_LENGTH: 32,       // 256 bits

  // AES-GCM parameters
  GCM_IV_LENGTH: 12,     // 96 bits (recommended for GCM)
  GCM_TAG_LENGTH: 16,    // 128 bits

  // Chunk parameters
  CHUNK_SIZE: 64 * 1024 * 1024, // 64 MiB
  MAX_CONCURRENT_CHUNKS: 4,
} as const;

// HKDF context labels - NEVER reuse these
export const HKDF_LABELS = {
  METADATA: 'meta:v1',
  SHARE: 'share:v1',
  FILE: (fileId: string): string => `file:${fileId}`,
  CHUNK: (index: number): string => `chunk:${index}`,
  THUMBNAIL: 'thumb:v1',
  RECOVERY: 'recovery:v1',
  FILENAME: 'filename:v1',
} as const;

// ==================== Browser Detection ====================

export interface BrowserInfo {
  isSafari: boolean;
  isIOS: boolean;
  isMacOS: boolean;
}

/**
 * Detect Safari browser for memory-constrained Argon2 parameters
 */
export function detectBrowser(): BrowserInfo {
  const ua = navigator.userAgent;
  const isSafari = /^((?!chrome|android).)*safari/i.test(ua);
  const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
  const isMacOS = /Mac OS X/.test(ua) && !isIOS;

  return { isSafari, isIOS, isMacOS };
}

/**
 * Get appropriate Argon2 memory parameter for current browser
 * @returns Memory in KiB
 */
export function getArgon2Memory(): number {
  const { isSafari, isIOS } = detectBrowser();

  if (isSafari && isIOS) {
    return ZK_CONSTANTS_V2.ARGON2_MEMORY_SAFARI_IOS;
  }
  if (isSafari) {
    return ZK_CONSTANTS_V2.ARGON2_MEMORY_SAFARI_MACOS;
  }
  return ZK_CONSTANTS_V2.ARGON2_MEMORY_DEFAULT;
}

// ==================== Random Generation ====================

/**
 * Generate cryptographically secure random bytes
 */
export function generateRandomBytes(length: number): Uint8Array {
  return randomBytes(length);
}

/**
 * Generate a random 256-bit master key
 * @returns 32 bytes
 */
export function generateMasterKey(): Uint8Array {
  return generateRandomBytes(ZK_CONSTANTS_V2.KEY_LENGTH);
}

/**
 * Generate a random salt for key derivation
 * @returns 32 bytes
 */
export function generateSalt(): Uint8Array {
  return generateRandomBytes(ZK_CONSTANTS_V2.SALT_LENGTH);
}

/**
 * Generate a random IV for AES-GCM
 * @returns 12 bytes
 */
export function generateIV(): Uint8Array {
  return generateRandomBytes(ZK_CONSTANTS_V2.GCM_IV_LENGTH);
}

// ==================== Argon2id Key Derivation ====================

interface Argon2Module {
  hash: (options: Argon2HashOptions) => Promise<Argon2Result>;
  ArgonType?: {
    Argon2id?: number;
  };
}

interface Argon2HashOptions {
  pass: string;
  salt: Uint8Array;
  time: number;
  mem: number;
  parallelism: number;
  hashLen: number;
  type: number;
}

interface Argon2Result {
  hash: ArrayBuffer;
  hashHex: string;
}

declare global {
  interface Window {
    MSStream?: unknown;
  }
}

let argon2Module: Argon2Module | null = null;
let argon2LoadPromise: Promise<Argon2Module> | null = null;

/**
 * Load Argon2 - uses the global argon2 object loaded via script tag in index.html
 * This is more reliable than dynamic imports for WASM-based modules
 */
async function getArgon2(): Promise<Argon2Module> {
  if (argon2Module) return argon2Module;
  if (argon2LoadPromise) return argon2LoadPromise;

  argon2LoadPromise = (async () => {
    try {
      // argon2-browser is loaded via script tag in index.html
      // It exposes window.argon2 with { hash, ArgonType, ... }
      const globalArgon2 = (window as any).argon2;
      
      if (globalArgon2 && typeof globalArgon2.hash === 'function') {
        argon2Module = globalArgon2 as Argon2Module;
        console.log('[ZK] Argon2 loaded from global (script tag)');
        return argon2Module;
      }
      
      // If not available yet, wait a bit and retry (script might still be loading)
      await new Promise(resolve => setTimeout(resolve, 100));
      
      const retryArgon2 = (window as any).argon2;
      if (retryArgon2 && typeof retryArgon2.hash === 'function') {
        argon2Module = retryArgon2 as Argon2Module;
        console.log('[ZK] Argon2 loaded from global (after retry)');
        return argon2Module;
      }
      
      // Log what's available for debugging
      console.error('[ZK] Argon2 not found on window. Available:', {
        hasArgon2: 'argon2' in window,
        argon2Type: typeof (window as any).argon2,
        argon2Keys: (window as any).argon2 ? Object.keys((window as any).argon2) : [],
      });
      
      throw new Error(
        'Argon2 module not loaded. Make sure argon2-browser.js is loaded via script tag in index.html'
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('[ZK] Argon2 loading error:', error);
      throw new Error(`Failed to load Argon2 module: ${errorMessage}`);
    }
  })();

  return argon2LoadPromise;
}

export interface Argon2Options {
  iterations?: number;
  parallelism?: number;
  /**
   * Memory cost in KiB. When set (login/unlock), exactly this value is used and
   * there is NO fallback: any other value would derive a different key and lock
   * the user out. Leave unset only when creating a new key (registration /
   * password change), and persist the `memory` returned by deriveKeyArgon2idWithParams.
   */
  memory?: number;
}

export interface Argon2DerivationResult {
  key: Uint8Array;
  /** Memory cost (KiB) actually used — must be stored as kdf_memory. */
  memory: number;
  iterations: number;
  parallelism: number;
}

/**
 * Reject a server-supplied PBKDF2 iteration count below the floor (see
 * ZK_CONSTANTS_V2.MIN_PBKDF2_ITERATIONS).
 */
export function assertPbkdf2Iterations(iterations: number): void {
  if (!Number.isFinite(iterations) || iterations < ZK_CONSTANTS_V2.MIN_PBKDF2_ITERATIONS) {
    throw new Error(`Refusing weak PBKDF2 parameters from server (${iterations} iterations)`);
  }
}

/**
 * Sanitize Argon2 params coming from the server. Older accounts may carry a
 * PBKDF2-style iteration count (e.g. 600000) or null memory.
 */
export function normalizeArgon2Params(params: {
  iterations?: number | null;
  memory?: number | null;
  parallelism?: number | null;
}): Argon2Options {
  const it = params.iterations;
  const opts: Argon2Options = {
    // Out-of-range counts (legacy PBKDF2-style values, or a weak 0/1) fall back
    // to the registration default, which is never weaker than what was sent.
    iterations:
      it && it >= ZK_CONSTANTS_V2.MIN_ARGON2_ITERATIONS && it <= 10
        ? it
        : ZK_CONSTANTS_V2.ARGON2_ITERATIONS,
    parallelism: params.parallelism ?? ZK_CONSTANTS_V2.ARGON2_PARALLELISM,
  };
  if (params.memory) {
    if (params.memory < ZK_CONSTANTS_V2.MIN_ARGON2_MEMORY) {
      throw new Error(
        `Refusing weak Argon2id parameters from server (memory ${params.memory} KiB)`
      );
    }
    opts.memory = params.memory;
  }
  return opts;
}

/**
 * Derive a key from password using Argon2id
 *
 * @param password - User password
 * @param salt - Salt (32 bytes)
 * @param options - Stored KDF params (pass `memory` on login!)
 * @returns Derived key (32 bytes)
 * @throws {Error} If Argon2id fails completely
 */
export async function deriveKeyArgon2id(
  password: string,
  salt: Uint8Array,
  options: Argon2Options = {}
): Promise<Uint8Array> {
  return (await deriveKeyArgon2idWithParams(password, salt, options)).key;
}

/**
 * Derive a key with Argon2id and report the exact parameters used.
 * Without `options.memory`, falls back to lower memory if allocation fails
 * (registration only) — the returned `memory` reflects what was really used.
 */
export async function deriveKeyArgon2idWithParams(
  password: string,
  salt: Uint8Array,
  options: Argon2Options = {}
): Promise<Argon2DerivationResult> {
  const argon2 = await getArgon2();

  const memoryLevels = [
    ZK_CONSTANTS_V2.ARGON2_MEMORY_DEFAULT,      // 64 MiB
    ZK_CONSTANTS_V2.ARGON2_MEMORY_SAFARI_IOS,   // 32 MiB
    16384,                                       // 16 MiB (emergency)
  ];

  let levelsToTry: number[];
  if (options.memory !== undefined) {
    // Must reproduce the stored parameters exactly — no fallback.
    levelsToTry = [options.memory];
  } else {
    // Start with browser-appropriate memory
    const startIndex = memoryLevels.indexOf(getArgon2Memory());
    levelsToTry = memoryLevels.slice(Math.max(0, startIndex));
  }

  const iterations = options.iterations ?? ZK_CONSTANTS_V2.ARGON2_ITERATIONS;
  const parallelism = options.parallelism ?? ZK_CONSTANTS_V2.ARGON2_PARALLELISM;

  // argon2-browser uses numeric types: Argon2d=0, Argon2i=1, Argon2id=2
  const ARGON2ID_TYPE = argon2.ArgonType?.Argon2id ?? 2;

  for (const memory of levelsToTry) {
    try {
      const result = await argon2.hash({
        pass: password,
        salt: salt,
        time: iterations,
        mem: memory,
        parallelism,
        hashLen: ZK_CONSTANTS_V2.KEY_LENGTH,
        type: ARGON2ID_TYPE,
      });

      return { key: new Uint8Array(result.hash), memory, iterations, parallelism };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isMemoryError =
        errorMessage.includes('memory') ||
        errorMessage.includes('allocation') ||
        errorMessage.includes('OOM');

      if (!isMemoryError || memory === levelsToTry[levelsToTry.length - 1]) {
        throw new Error(`Argon2id failed: ${errorMessage}`);
      }
      // Try next lower memory level
      console.warn(`Argon2id: Memory ${memory}KB failed, trying lower...`);
    }
  }

  throw new Error('Argon2id failed at all memory levels');
}

/**
 * PBKDF2 fallback - ONLY use with explicit user consent
 */
export function deriveKeyPBKDF2Fallback(password: string, salt: Uint8Array): Uint8Array {
  console.warn('Using PBKDF2 fallback - less secure than Argon2id');

  const passwordBytes = utf8ToBytes(password);
  return pbkdf2(sha256, passwordBytes, salt, {
    c: ZK_CONSTANTS_V2.PBKDF2_ITERATIONS,
    dkLen: ZK_CONSTANTS_V2.KEY_LENGTH,
  });
}

// ==================== HKDF Key Derivation ====================

/**
 * Derive a key using HKDF-SHA256
 * @param masterKey - Input key material
 * @param label - Context label (unique per key type)
 * @returns Derived key (32 bytes)
 */
export function deriveKeyHKDF(masterKey: Uint8Array, label: string): Uint8Array {
  const info = utf8ToBytes(label);
  return hkdf(sha256, masterKey, undefined, info, ZK_CONSTANTS_V2.KEY_LENGTH);
}

/**
 * Derive metadata encryption key
 */
export function deriveMetadataKey(masterKey: Uint8Array): Uint8Array {
  return deriveKeyHKDF(masterKey, HKDF_LABELS.METADATA);
}

/**
 * Derive share encryption key
 */
export function deriveShareKey(masterKey: Uint8Array): Uint8Array {
  return deriveKeyHKDF(masterKey, HKDF_LABELS.SHARE);
}

/**
 * Derive file encryption key
 */
export function deriveFileKey(masterKey: Uint8Array, fileId: string): Uint8Array {
  return deriveKeyHKDF(masterKey, HKDF_LABELS.FILE(fileId));
}

/**
 * Derive chunk encryption key
 */
export function deriveChunkKey(fileKey: Uint8Array, chunkIndex: number): Uint8Array {
  return deriveKeyHKDF(fileKey, HKDF_LABELS.CHUNK(chunkIndex));
}

/**
 * Derive thumbnail encryption key
 */
export function deriveThumbnailKey(fileKey: Uint8Array): Uint8Array {
  return deriveKeyHKDF(fileKey, HKDF_LABELS.THUMBNAIL);
}

/**
 * Derive recovery key from BIP39 seed
 * @param seed - Full BIP39 seed (64 bytes)
 */
export function deriveRecoveryKey(seed: Uint8Array): Uint8Array {
  return deriveKeyHKDF(seed, HKDF_LABELS.RECOVERY);
}

/**
 * Derive filename encryption key
 */
export function deriveFilenameKey(masterKey: Uint8Array): Uint8Array {
  return deriveKeyHKDF(masterKey, HKDF_LABELS.FILENAME);
}

// ==================== AES-GCM Encryption with AAD ====================

interface AESGCMResult {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  tag: Uint8Array;
}

/**
 * Encrypt data using AES-256-GCM with Additional Authenticated Data
 * @param plaintext
 * @param key - 32 bytes
 * @param aad - Additional authenticated data (optional)
 * @param iv - 12 bytes (optional, auto-generated if not provided)
 */
export function encryptAESGCM(
  plaintext: Uint8Array,
  key: Uint8Array,
  aad: Uint8Array | null = null,
  iv: Uint8Array | null = null
): AESGCMResult {
  if (key.length !== ZK_CONSTANTS_V2.KEY_LENGTH) {
    throw new Error(`Invalid key length: ${key.length}, expected ${ZK_CONSTANTS_V2.KEY_LENGTH}`);
  }

  const actualIV = iv ?? generateIV();
  const cipher = aad ? gcm(key, actualIV, aad) : gcm(key, actualIV);
  const encrypted = cipher.encrypt(plaintext);

  // Split ciphertext and tag
  const ciphertext = encrypted.slice(0, -ZK_CONSTANTS_V2.GCM_TAG_LENGTH);
  const tag = encrypted.slice(-ZK_CONSTANTS_V2.GCM_TAG_LENGTH);

  return { ciphertext, iv: actualIV, tag };
}

/**
 * Decrypt data using AES-256-GCM with AAD verification
 * @param ciphertext
 * @param key
 * @param iv
 * @param tag
 * @param aad - Must match encryption AAD
 */
export function decryptAESGCM(
  ciphertext: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array,
  tag: Uint8Array,
  aad: Uint8Array | null = null
): Uint8Array {
  if (key.length !== ZK_CONSTANTS_V2.KEY_LENGTH) {
    throw new Error(`Invalid key length: ${key.length}`);
  }
  if (iv.length !== ZK_CONSTANTS_V2.GCM_IV_LENGTH) {
    throw new Error(`Invalid IV length: ${iv.length}`);
  }

  // Reconstruct encrypted data
  const encrypted = new Uint8Array(ciphertext.length + tag.length);
  encrypted.set(ciphertext);
  encrypted.set(tag, ciphertext.length);

  const cipher = aad ? gcm(key, iv, aad) : gcm(key, iv);

  try {
    return cipher.decrypt(encrypted);
  } catch (error) {
    throw new Error('Decryption failed: Authentication tag mismatch or corrupted data');
  }
}

// ==================== Chunk Encryption with AAD ====================

/**
 * Encrypt a file chunk with AAD containing file ID and chunk index
 * Format: VERSION (1 byte) + IV (12 bytes) + ciphertext + tag (16 bytes)
 *
 * @param chunkData
 * @param fileKey
 * @param fileId
 * @param chunkIndex
 * @returns Encrypted chunk with version prefix
 */
export function encryptChunkV2(
  chunkData: Uint8Array,
  fileKey: Uint8Array,
  fileId: string,
  chunkIndex: number
): Uint8Array {
  // Derive chunk-specific key
  const chunkKey = deriveChunkKey(fileKey, chunkIndex);

  // AAD prevents chunk reordering/substitution attacks
  const aad = utf8ToBytes(`file:${fileId}:chunk:${chunkIndex}`);

  const { ciphertext, iv, tag } = encryptAESGCM(chunkData, chunkKey, aad);

  // Format: VERSION + IV + ciphertext + tag
  const result = new Uint8Array(1 + iv.length + ciphertext.length + tag.length);
  result[0] = ZK_CONSTANTS_V2.VERSION;
  result.set(iv, 1);
  result.set(ciphertext, 1 + iv.length);
  result.set(tag, 1 + iv.length + ciphertext.length);

  return result;
}

/**
 * Decrypt a V2 encrypted chunk
 */
export function decryptChunkV2(
  encryptedChunk: Uint8Array,
  fileKey: Uint8Array,
  fileId: string,
  chunkIndex: number
): Uint8Array {
  // Verify version
  if (encryptedChunk[0] !== ZK_CONSTANTS_V2.VERSION) {
    throw new Error(`Unknown encryption version: ${encryptedChunk[0]}`);
  }

  const IV_START = 1;
  const IV_END = 1 + ZK_CONSTANTS_V2.GCM_IV_LENGTH;
  const TAG_LENGTH = ZK_CONSTANTS_V2.GCM_TAG_LENGTH;

  const iv = encryptedChunk.slice(IV_START, IV_END);
  const ciphertextWithTag = encryptedChunk.slice(IV_END);
  const ciphertext = ciphertextWithTag.slice(0, -TAG_LENGTH);
  const tag = ciphertextWithTag.slice(-TAG_LENGTH);

  // Derive chunk-specific key
  const chunkKey = deriveChunkKey(fileKey, chunkIndex);

  // Reconstruct AAD
  const aad = utf8ToBytes(`file:${fileId}:chunk:${chunkIndex}`);

  return decryptAESGCM(ciphertext, chunkKey, iv, tag, aad);
}

// ==================== Master Key Encryption ====================

interface EncryptedMasterKey {
  encryptedMasterKey: string;
  iv: string;
}

/**
 * Encrypt master key with password-derived key
 */
export function encryptMasterKeyV2(
  masterKey: Uint8Array,
  derivedKey: Uint8Array
): EncryptedMasterKey {
  const { ciphertext, iv, tag } = encryptAESGCM(masterKey, derivedKey);

  // Combine ciphertext + tag
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);

  return {
    encryptedMasterKey: bytesToBase64(combined),
    iv: bytesToBase64(iv),
  };
}

/**
 * Decrypt master key with password-derived key
 */
export function decryptMasterKeyV2(
  encryptedMasterKeyB64: string,
  derivedKey: Uint8Array,
  ivB64: string
): Uint8Array {
  const encrypted = base64ToBytes(encryptedMasterKeyB64);
  const iv = base64ToBytes(ivB64);

  const ciphertext = encrypted.slice(0, -ZK_CONSTANTS_V2.GCM_TAG_LENGTH);
  const tag = encrypted.slice(-ZK_CONSTANTS_V2.GCM_TAG_LENGTH);

  return decryptAESGCM(ciphertext, derivedKey, iv, tag);
}

// ==================== Metadata Encryption ====================

interface FileMetadata {
  name: string;
  path?: string;
  size: number;
  mime: string;
  created: string | number;
}

/**
 * Encrypt file metadata
 * @param metadata - { name, path, size, mime, created }
 * @param masterKey
 * @returns Base64 encoded encrypted metadata
 */
export function encryptMetadata(metadata: FileMetadata, masterKey: Uint8Array): string {
  const metadataKey = deriveMetadataKey(masterKey);
  const plaintext = utf8ToBytes(JSON.stringify(metadata));

  const { ciphertext, iv, tag } = encryptAESGCM(plaintext, metadataKey);

  // Format: IV + ciphertext + tag
  const result = new Uint8Array(iv.length + ciphertext.length + tag.length);
  result.set(iv);
  result.set(ciphertext, iv.length);
  result.set(tag, iv.length + ciphertext.length);

  return bytesToBase64(result);
}

/**
 * Decrypt file metadata
 */
export function decryptMetadata(encryptedMetadataB64: string, masterKey: Uint8Array): FileMetadata {
  const encrypted = base64ToBytes(encryptedMetadataB64);

  const IV_LENGTH = ZK_CONSTANTS_V2.GCM_IV_LENGTH;
  const TAG_LENGTH = ZK_CONSTANTS_V2.GCM_TAG_LENGTH;

  const iv = encrypted.slice(0, IV_LENGTH);
  const ciphertext = encrypted.slice(IV_LENGTH, -TAG_LENGTH);
  const tag = encrypted.slice(-TAG_LENGTH);

  const metadataKey = deriveMetadataKey(masterKey);
  const plaintext = decryptAESGCM(ciphertext, metadataKey, iv, tag);

  const decoder = new TextDecoder();
  return JSON.parse(decoder.decode(plaintext)) as FileMetadata;
}

// ==================== Metadata Binding (file id AAD) ====================

/** Value of `metadata_binding` for files whose name and file key are bound to their id. */
export const METADATA_BINDING_V1 = 1;

export type MetadataKind = 'name' | 'filekey';

/**
 * AAD that binds an encrypted filename / file key to its file id, so the server
 * cannot swap these ciphertexts between files (or present one file's key as
 * another's). The id is chosen by the client before encrypting.
 */
export function metadataAAD(kind: MetadataKind, fileId: string): Uint8Array {
  return utf8ToBytes(`ecs-zk-meta-v1\0${kind}\0${fileId.toLowerCase()}`);
}

/** Bound file id for a file record, or undefined for legacy (unbound) files. */
export function boundFileId(file: {
  metadata_binding?: number | null;
  file_id?: string;
  id?: string;
}): string | undefined {
  if (file.metadata_binding !== METADATA_BINDING_V1) return undefined;
  const id = file.file_id ?? file.id;
  if (!id) throw new Error('Bound file is missing its id');
  return id;
}

/** `fileId` when the record is bound (metadata_binding = 1), else undefined. */
export function bindingId(fileId: string, binding?: number | null): string | undefined {
  return binding === METADATA_BINDING_V1 ? fileId : undefined;
}

function joinCtTag(ciphertext: Uint8Array, tag: Uint8Array): Uint8Array {
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);
  return combined;
}

/** Wrap a file key with the master key, AAD-bound to `fileId`. */
export function encryptFileKeyBound(
  fileKey: Uint8Array,
  masterKey: Uint8Array,
  fileId: string
): { encryptedFileKey: string; iv: string } {
  const { ciphertext, iv, tag } = encryptAESGCM(fileKey, masterKey, metadataAAD('filekey', fileId));
  return { encryptedFileKey: bytesToBase64(joinCtTag(ciphertext, tag)), iv: bytesToBase64(iv) };
}

/** Unwrap a file key that was bound to `fileId`; throws if it belongs to another file. */
export function decryptFileKeyBound(
  encryptedFileKeyB64: string,
  masterKey: Uint8Array,
  ivB64: string,
  fileId: string
): Uint8Array {
  const encrypted = base64ToBytes(encryptedFileKeyB64);
  const ciphertext = encrypted.slice(0, -ZK_CONSTANTS_V2.GCM_TAG_LENGTH);
  const tag = encrypted.slice(-ZK_CONSTANTS_V2.GCM_TAG_LENGTH);
  return decryptAESGCM(
    ciphertext,
    masterKey,
    base64ToBytes(ivB64),
    tag,
    metadataAAD('filekey', fileId)
  );
}

// ==================== Filename Encryption ====================

interface EncryptedFilename {
  encryptedFilename: string;
  filenameIV: string;
}

/**
 * Encrypt filename for ZK storage
 * @param filename - Plaintext filename
 * @param masterKey
 * @returns { encryptedFilename, filenameIV } - Base64 encoded
 */
export function encryptFilename(
  filename: string,
  masterKey: Uint8Array,
  fileId?: string
): EncryptedFilename {
  const filenameKey = deriveFilenameKey(masterKey);
  const plaintext = utf8ToBytes(filename);

  const aad = fileId ? metadataAAD('name', fileId) : null;
  const { ciphertext, iv, tag } = encryptAESGCM(plaintext, filenameKey, aad);

  // Combine ciphertext + tag
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);

  return {
    encryptedFilename: bytesToBase64(combined),
    filenameIV: bytesToBase64(iv),
  };
}

/**
 * Decrypt filename from ZK storage
 * @param encryptedFilenameB64 - Base64 encoded encrypted filename
 * @param filenameIVB64 - Base64 encoded IV
 * @param masterKey
 * @returns Decrypted filename
 */
export function decryptFilename(
  encryptedFilenameB64: string,
  filenameIVB64: string,
  masterKey: Uint8Array,
  fileId?: string
): string {
  const encrypted = base64ToBytes(encryptedFilenameB64);
  const iv = base64ToBytes(filenameIVB64);

  const ciphertext = encrypted.slice(0, -ZK_CONSTANTS_V2.GCM_TAG_LENGTH);
  const tag = encrypted.slice(-ZK_CONSTANTS_V2.GCM_TAG_LENGTH);

  const filenameKey = deriveFilenameKey(masterKey);
  const aad = fileId ? metadataAAD('name', fileId) : null;
  const plaintext = decryptAESGCM(ciphertext, filenameKey, iv, tag, aad);

  const decoder = new TextDecoder();
  return decoder.decode(plaintext);
}

// ==================== Version Detection ====================

export type EncryptionVersion = 'v1' | 'v2';

/**
 * Detect encryption version from encrypted data
 */
export function detectEncryptionVersion(encryptedData: Uint8Array): EncryptionVersion {
  if (encryptedData[0] === ZK_CONSTANTS_V2.VERSION) {
    return 'v2';
  }
  return 'v1'; // Legacy format
}

// ==================== Hashing ====================

/**
 * Hash a derived key for server verification
 * @returns Hex string
 */
export function hashDerivedKey(derivedKey: Uint8Array): string {
  const hash = sha256(derivedKey);
  return bytesToHex(hash);
}

// ==================== Encoding Utilities ====================

/**
 * Convert Uint8Array to base64
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary);
}

/**
 * Convert base64 to Uint8Array
 */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Re-export from noble for convenience
export { bytesToHex, hexToBytes };

// ==================== Memory Management ====================

/**
 * Securely clear sensitive data (best effort in JS)
 */
export function secureClear(data: Uint8Array | null | undefined): void {
  if (data?.fill) {
    data.fill(0);
  }
}

// ==================== Default Export ====================

export default {
  ZK_CONSTANTS_V2,
  HKDF_LABELS,
  detectBrowser,
  getArgon2Memory,
  generateRandomBytes,
  generateMasterKey,
  generateSalt,
  generateIV,
  deriveKeyArgon2id,
  deriveKeyPBKDF2Fallback,
  deriveKeyHKDF,
  deriveMetadataKey,
  deriveShareKey,
  deriveFileKey,
  deriveChunkKey,
  deriveThumbnailKey,
  deriveRecoveryKey,
  deriveFilenameKey,
  encryptAESGCM,
  decryptAESGCM,
  encryptChunkV2,
  decryptChunkV2,
  encryptMasterKeyV2,
  decryptMasterKeyV2,
  encryptMetadata,
  decryptMetadata,
  encryptFilename,
  decryptFilename,
  metadataAAD,
  boundFileId,
  encryptFileKeyBound,
  decryptFileKeyBound,
  detectEncryptionVersion,
  hashDerivedKey,
  bytesToBase64,
  base64ToBytes,
  bytesToHex,
  hexToBytes,
  secureClear,
};
