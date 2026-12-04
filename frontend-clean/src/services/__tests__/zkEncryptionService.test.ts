import { File as NodeFile } from 'node:buffer';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Deterministic Argon2 stand-in: output depends on password, salt and cost,
// so wrong passwords still fail to unwrap the master key.
type HashOpts = { pass: string; salt: Uint8Array; mem: number; time: number; hashLen: number };
const argonHash = vi.fn(async (o: HashOpts) => {
  const enc = new TextEncoder().encode(`${o.pass}|${o.mem}|${o.time}|`);
  const buf = new Uint8Array(enc.length + o.salt.length);
  buf.set(enc);
  buf.set(o.salt, enc.length);
  const out = sha256(buf).slice(0, o.hashLen);
  return { hash: out.buffer, hashHex: '' };
});
(window as unknown as { argon2: unknown }).argon2 = { hash: argonHash, ArgonType: { Argon2id: 2 } };

vi.mock('../../workers/zkEncryptWorkerPool', async () => {
  const v2 = await import('../../utils/zkCryptoV2');
  return {
    getEncryptWorkerPool: () => ({
      encryptChunk: async (c: Uint8Array, k: Uint8Array, id: string, i: number) =>
        v2.encryptChunkV2(c, k, id, i),
    }),
  };
});

import * as zk from '../zkEncryptionService';
import {
  bytesToHexString,
  deriveKeyFromPassword,
  encryptAESGCM,
  encryptMasterKey,
  generateMasterKey,
  generateSalt,
  hashDerivedKey,
  ZK_CONSTANTS,
} from '../../utils/zkCrypto';

import { ZK_CONSTANTS_V2 } from '../../utils/zkCryptoV2';

const CHUNK = ZK_CONSTANTS.CHUNK_SIZE;
// The real floor is 600k, about 1s per derivation here. Tests about unlock
// state run legacy PBKDF2 accounts at a fast count with the floor lowered to
// match; 'refuses weak KDF parameters' checks the real floor.
const PBKDF2_REAL_MIN = ZK_CONSTANTS_V2.MIN_PBKDF2_ITERATIONS;
const PBKDF2_FAST = 1000;
const kdfFloors = ZK_CONSTANTS_V2 as { MIN_PBKDF2_ITERATIONS: number };
function withFastPbkdf2Floor() {
  beforeEach(() => {
    kdfFloors.MIN_PBKDF2_ITERATIONS = PBKDF2_FAST;
  });
  afterEach(() => {
    kdfFloors.MIN_PBKDF2_ITERATIONS = PBKDF2_REAL_MIN;
  });
}
const bytes = (...b: number[]) => new Uint8Array(b);
const text = (s: string) => Array.from(new TextEncoder().encode(s));
const arr = (u: Uint8Array) => Array.from(u);
// jsdom's File lacks arrayBuffer(); Node's File is spec-complete.
const mkFile = (parts: string[], name: string, opts?: { type?: string }) =>
  new NodeFile(parts, name, opts) as unknown as File;

beforeAll(() => {
  Object.defineProperty(navigator, 'userAgent', {
    value: 'Mozilla/5.0 (X11) Chrome/130.0 Safari/537.36',
    configurable: true,
  });
});
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  zk.lockZKSession();
});
afterEach(() => zk.lockZKSession());

async function register(password = 'correct horse') {
  const reg = await zk.generateZKRegistrationData(password);
  zk.lockZKSession();
  return reg;
}

describe('session lifecycle', () => {
  it('registration unlocks, lock clears, and the right password unlocks again', async () => {
    const reg = await zk.generateZKRegistrationData('pw-1');
    expect(zk.isZKSessionUnlocked()).toBe(true);
    expect(reg.kdfAlgorithm).toBe('argon2id');
    expect(reg.kdfSalt).toMatch(/^[0-9a-f]{64}$/);

    zk.lockZKSession();
    expect(zk.getZKSessionStatus()).toEqual({
      isUnlocked: false,
      hasMasterKey: false,
      hasDerivedKey: false,
    });
    expect(() => zk.encryptFilename('x')).toThrow('session is locked');

    await expect(zk.unlockZKSession('wrong', reg)).resolves.toBe(false);
    await expect(zk.unlockZKSession('pw-1', reg)).resolves.toBe(true);
    expect(zk.getZKSessionStatus()).toEqual({
      isUnlocked: true,
      hasMasterKey: true,
      hasDerivedKey: true,
    });
    // already unlocked: no KDF work
    const calls = argonHash.mock.calls.length;
    await expect(zk.unlockZKSession('anything', reg)).resolves.toBe(true);
    expect(argonHash.mock.calls.length).toBe(calls);
  });

  it('concurrent unlocks share one KDF run', async () => {
    const reg = await register();
    const calls = argonHash.mock.calls.length;
    const [a, b] = await Promise.all([
      zk.unlockZKSession('correct horse', reg),
      zk.unlockZKSession('correct horse', reg),
    ]);
    expect([a, b]).toEqual([true, true]);
    expect(argonHash.mock.calls.length).toBe(calls + 1);
  });

  it.each(['kdfSalt', 'encryptedMasterKey', 'masterKeyIV'])(
    'fails to unlock without %s',
    async (field) => {
      const reg = await register();
      const data = { ...reg, [field]: '' } as Parameters<typeof zk.unlockZKSession>[1];
      await expect(zk.unlockZKSession('correct horse', data)).resolves.toBe(false);
    }
  );

  describe('legacy PBKDF2 accounts', () => {
    withFastPbkdf2Floor();

    it('accepts the legacy kdf_iv field and PBKDF2 accounts', async () => {
      const salt = bytesToHexString(generateSalt());
      const derived = deriveKeyFromPassword('legacy', salt, PBKDF2_FAST);
      const { encryptedMasterKey, iv } = encryptMasterKey(generateMasterKey(), derived);
      const data = {
        kdfSalt: salt,
        encryptedMasterKey,
        kdf_iv: iv,
        kdfAlgorithm: 'pbkdf2' as const,
        kdfIterations: PBKDF2_FAST,
      };
      await expect(zk.unlockZKSession('legacy', data)).resolves.toBe(true);
      await expect(
        zk.getPasswordHashForLogin('legacy', salt, PBKDF2_FAST, 'pbkdf2')
      ).resolves.toBe(hashDerivedKey(derived));
    });

    it('a failed synchronous unlock does not stick to later attempts', async () => {
      // PBKDF2 unlocks finish without awaiting; a wrong password must not make
      // every later unlock fail, and a success must not make later ones pass.
      const salt = bytesToHexString(generateSalt());
      const derived = deriveKeyFromPassword('legacy', salt, PBKDF2_FAST);
      const { encryptedMasterKey, iv } = encryptMasterKey(generateMasterKey(), derived);
      const data = {
        kdfSalt: salt,
        encryptedMasterKey,
        masterKeyIV: iv,
        kdfAlgorithm: 'pbkdf2' as const,
        kdfIterations: PBKDF2_FAST,
      };
      await expect(zk.unlockZKSession('wrong', data)).resolves.toBe(false);
      await expect(zk.unlockZKSession('legacy', data)).resolves.toBe(true);
      zk.lockZKSession();
      await expect(zk.unlockZKSession('wrong', data)).resolves.toBe(false);
      expect(zk.isZKSessionUnlocked()).toBe(false);

      const reg = await register();
      await expect(zk.unlockZKSession('correct horse', { ...reg, kdfSalt: '' })).resolves.toBe(false);
      await expect(zk.unlockZKSession('correct horse', reg)).resolves.toBe(true);
    });
  });

  it('refuses weak KDF parameters sent by the server', async () => {
    // A compromised ZK service must not be able to downgrade the KDF to get a
    // cheaply brute-forceable login hash.
    const salt = bytesToHexString(generateSalt());
    await expect(zk.getPasswordHashForLogin('pw', salt, 1, 'pbkdf2')).rejects.toThrow(
      /weak PBKDF2/
    );
    await expect(
      zk.getPasswordHashForLogin('pw', salt, PBKDF2_REAL_MIN - 1, 'pbkdf2')
    ).rejects.toThrow(/weak PBKDF2/);
    await expect(zk.getPasswordHashForLogin('pw', salt, 3, 'argon2id', 8)).rejects.toThrow(
      /weak Argon2id/
    );

    const reg = await register();
    await expect(
      zk.unlockZKSession('correct horse', { ...reg, kdfMemory: 8 })
    ).resolves.toBe(false);
    await expect(
      zk.unlockZKSession('correct horse', {
        ...reg,
        kdfAlgorithm: 'pbkdf2' as const,
        kdfIterations: 1,
      })
    ).resolves.toBe(false);
  });

  it('login hash matches the registration hash for argon2id', async () => {
    const reg = await register('pw-2');
    await expect(
      zk.getPasswordHashForLogin(
        'pw-2',
        reg.kdfSalt,
        reg.kdfIterations,
        'argon2id',
        reg.kdfMemory,
        reg.kdfParallelism
      )
    ).resolves.toBe(reg.passwordHash);
    await expect(zk.getPasswordHashForLogin('nope', reg.kdfSalt, reg.kdfIterations)).resolves.not.toBe(
      reg.passwordHash
    );
  });

  it('re-encrypting with a new password keeps the same master key', async () => {
    const reg = await zk.generateZKRegistrationData('old');
    const prep = await zk.prepareFileForEncryption(mkFile(['x'], 'a.txt'));
    const updated = await zk.reEncryptMasterKeyWithNewPassword('new');
    zk.lockZKSession();
    await expect(zk.unlockZKSession('old', updated)).resolves.toBe(false);
    await expect(zk.unlockZKSession('new', updated)).resolves.toBe(true);
    expect(zk.prepareFileForDecryption(prep.encryptedFileKey, prep.fileKeyIV)).toEqual(prep.fileKey);
    expect(updated.kdfSalt).not.toBe(reg.kdfSalt);
  });

  it('re-encrypting requires an unlocked session', async () => {
    await expect(zk.reEncryptMasterKeyWithNewPassword('x')).rejects.toThrow('locked');
  });

  it('debug export is limited to development', () => {
    expect(() => zk.exportSessionDebug()).toThrow('development');
  });
});

describe('recovery phrase', () => {
  it('recovers the same master key from the phrase', async () => {
    await zk.generateZKRegistrationData('pw');
    const prep = await zk.prepareFileForEncryption(mkFile(['x'], 'a'));
    const rec = zk.generateRecoveryPhraseData();
    expect(rec.recoveryPhrase.split(' ').length).toBeGreaterThanOrEqual(12);
    expect(zk.verifyRecoveryPhrase(rec.recoveryPhrase)).toBe(true);
    expect(zk.getRecoveryPhraseHash(rec.recoveryPhrase)).toBe(rec.recoveryPhraseHash);

    zk.lockZKSession();
    expect(
      zk.recoverMasterKeyFromPhrase(rec.recoveryPhrase, rec.recoveryEncryptedMasterKey, rec.recoveryIV)
    ).toBe(true);
    expect(zk.prepareFileForDecryption(prep.encryptedFileKey, prep.fileKeyIV)).toEqual(prep.fileKey);
  });

  it('rejects malformed phrases', async () => {
    await zk.generateZKRegistrationData('pw');
    const rec = zk.generateRecoveryPhraseData();
    zk.lockZKSession();
    expect(zk.verifyRecoveryPhrase('not a phrase')).toBe(false);
    expect(zk.recoverMasterKeyFromPhrase('not a phrase', rec.recoveryEncryptedMasterKey, rec.recoveryIV)).toBe(
      false
    );
    expect(zk.isZKSessionUnlocked()).toBe(false);
  });

  it('needs an unlocked session to generate', () => {
    expect(() => zk.generateRecoveryPhraseData()).toThrow('locked');
  });
});

describe('file keys and chunks', () => {
  beforeEach(async () => {
    await zk.generateZKRegistrationData('pw');
  });

  it('wraps file keys, optionally bound to the file id', async () => {
    const file = mkFile(['hello'], 'h.txt', { type: 'text/plain' });
    const plain = await zk.prepareFileForEncryption(file);
    expect(plain).toMatchObject({ fileName: 'h.txt', fileSize: 5, mimeType: 'text/plain' });
    expect(plain.fileKey).toHaveLength(32);
    expect(zk.prepareFileForDecryption(plain.encryptedFileKey, plain.fileKeyIV)).toEqual(plain.fileKey);

    const bound = await zk.prepareFileForEncryption(file, null, 'file-A');
    expect(zk.prepareFileForDecryption(bound.encryptedFileKey, bound.fileKeyIV, 'file-A')).toEqual(
      bound.fileKey
    );
    expect(() => zk.prepareFileForDecryption(bound.encryptedFileKey, bound.fileKeyIV, 'file-B')).toThrow();
  });

  it('decrypts V2 chunks bound to file id and index, and nothing else', async () => {
    const { fileKey } = await zk.prepareFileForEncryption(mkFile([''], 'x'));
    const ct = zk.encryptFileChunkV2(new TextEncoder().encode('chunk-data'), fileKey, 'file-A', 3);
    expect(arr(zk.decryptFileChunk(ct, fileKey, 'file-A', 3))).toEqual(text('chunk-data'));
    expect(() => zk.decryptFileChunk(ct, fileKey, 'file-B', 3)).toThrow('Decryption failed');
    expect(() => zk.decryptFileChunk(ct, fileKey, 'file-A', 4)).toThrow('Decryption failed');
  });

  it('decrypts legacy V1 chunks by index', async () => {
    const { fileKey } = await zk.prepareFileForEncryption(mkFile([''], 'x'));
    const { encryptedData, tag } = zk.encryptFileChunk(new TextEncoder().encode('legacy'), fileKey, 2);
    const stored = new Uint8Array([...encryptedData, ...tag]); // ciphertext || tag
    expect(arr(zk.decryptFileChunk(stored, fileKey, 2))).toEqual(text('legacy'));
    expect(arr(zk.decryptFileChunk(stored, fileKey, 'any-id', 2))).toEqual(text('legacy'));
  });

  it('decrypts IV-prepended chunks', async () => {
    const { fileKey } = await zk.prepareFileForEncryption(mkFile([''], 'x'));
    const { ciphertext, iv, tag } = encryptAESGCM(new TextEncoder().encode('iv-first-format'), fileKey);
    const blob = new Uint8Array([...iv, ...ciphertext, ...tag]);
    expect(arr(zk.decryptFileChunk(blob, fileKey))).toEqual(text('iv-first-format'));
  });

  it('rejects garbage', async () => {
    const { fileKey } = await zk.prepareFileForEncryption(mkFile([''], 'x'));
    expect(() => zk.decryptFileChunk(bytes(1, 2, 3), fileKey)).toThrow('Decryption failed');
    expect(() => zk.decryptFileChunk(new Uint8Array(64), fileKey)).toThrow('Decryption failed');
  });
});

describe('whole-file helpers', () => {
  beforeEach(async () => {
    await zk.generateZKRegistrationData('pw');
  });

  it('encryptFile / decryptFile round-trip, and the returned key is usable', async () => {
    const file = mkFile(['secret contents'], 's.bin', { type: 'application/x-test' });
    const progress = vi.fn();
    const enc = await zk.encryptFile(file, progress);
    expect(enc.totalChunks).toBe(1);
    expect(enc.originalSize).toBe(15);
    expect(enc.fileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(progress).toHaveBeenCalledWith(15, 15);
    expect(enc.fileKey.some((b) => b !== 0)).toBe(true);
    expect(zk.prepareFileForDecryption(enc.encryptedFileKey, enc.fileKeyIV)).toEqual(enc.fileKey);

    const decProgress = vi.fn();
    const blob = await zk.decryptFile(
      enc.encryptedChunks.map((c) => ({ data: c.data, iv: '', index: c.index })),
      enc.encryptedFileKey,
      enc.fileKeyIV,
      decProgress
    );
    const out = await new Promise<string>((res) => {
      const r = new FileReader();
      r.onload = () => res(r.result as string);
      r.readAsText(blob);
    });
    expect(out).toBe('secret contents');
    expect(decProgress).toHaveBeenCalled();
  });

  it('encryptFileV2 produces file-id-bound chunks', async () => {
    const file = mkFile(['v2 data'], 'v.bin');
    const progress = vi.fn();
    const enc = await zk.encryptFileV2(file, 'file-Z', progress);
    expect(progress).toHaveBeenCalledWith(7, 7);
    const key = zk.prepareFileForDecryption(enc.encryptedFileKey, enc.fileKeyIV);
    expect(arr(zk.decryptFileChunk(enc.encryptedChunks[0]!.data, key, 'file-Z', 0))).toEqual(text('v2 data'));
  });

  it('splits files into chunk descriptors', async () => {
    const fake = { size: CHUNK * 2 + 5 } as File;
    const chunks = await zk.getFileChunks(fake);
    expect(chunks.map((c) => [c.index, c.size])).toEqual([
      [0, CHUNK],
      [1, CHUNK],
      [2, 5],
    ]);
    const data = await zk.readFileChunk(mkFile(['abcdef'], 'f'), 1, 4);
    expect(new TextDecoder().decode(data)).toBe('bcd');
  });
});

describe('metadata and filenames', () => {
  beforeEach(async () => {
    await zk.generateZKRegistrationData('pw');
  });

  it('metadata round-trips and leaks only coarse hints', () => {
    const file = mkFile(['x'.repeat(3000)], 'report.pdf', { type: 'application/pdf' });
    const { encryptedMetadata, plaintextHints } = zk.prepareEncryptedMetadata(file, '/docs');
    expect(plaintextHints).toEqual({ sizeHint: 3, typeHint: 'application' });
    expect(encryptedMetadata).not.toContain('report');
    expect(zk.decryptMetadata(encryptedMetadata)).toMatchObject({
      name: 'report.pdf',
      path: '/docs',
      size: 3000,
      mime: 'application/pdf',
    });
    const untyped = zk.prepareEncryptedMetadata(mkFile([''], 'n'));
    expect(untyped.plaintextHints.typeHint).toBe('unknown');
    expect(zk.decryptMetadata(untyped.encryptedMetadata).mime).toBe('application/octet-stream');
  });

  it('filenames round-trip, optionally bound to the file id', () => {
    const plain = zk.encryptFilename('holiday.jpg');
    expect(zk.decryptFilename(plain.encryptedFilename, plain.filenameIV)).toBe('holiday.jpg');
    const bound = zk.encryptFilename('bound.jpg', 'file-1');
    expect(zk.decryptFilename(bound.encryptedFilename, bound.filenameIV, 'file-1')).toBe('bound.jpg');
    expect(zk.decryptFilenameSafe(bound.encryptedFilename, bound.filenameIV, 'fallback', 'file-2')).toBe(
      'fallback'
    );
  });

  it('decryptFilenameSafe falls back when locked or missing data', () => {
    const enc = zk.encryptFilename('a.txt');
    expect(zk.decryptFilenameSafe(enc.encryptedFilename, enc.filenameIV)).toBe('a.txt');
    expect(zk.decryptFilenameSafe('', enc.filenameIV)).toBe('Encrypted File');
    zk.lockZKSession();
    expect(zk.decryptFilenameSafe(enc.encryptedFilename, enc.filenameIV, 'locked')).toBe('locked');
  });
});
