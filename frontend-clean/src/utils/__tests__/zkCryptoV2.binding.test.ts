import { describe, it, expect } from 'vitest';
import {
  encryptFilename,
  decryptFilename,
  encryptFileKeyBound,
  decryptFileKeyBound,
  boundFileId,
  bindingId,
  METADATA_BINDING_V1,
} from '../zkCryptoV2';
import { decryptFileKey } from '../zkCrypto';

const masterKey = new Uint8Array(32).fill(7);
const FILE_A = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const FILE_B = '8c6ad1a2-0b7e-4d7c-9b1e-6c2f0a9d4e55';

describe('metadata binding (file id AAD)', () => {
  it('bound filename only decrypts for its own file id', () => {
    const { encryptedFilename, filenameIV } = encryptFilename('report.pdf', masterKey, FILE_A);
    expect(decryptFilename(encryptedFilename, filenameIV, masterKey, FILE_A)).toBe('report.pdf');
    // id comparison is case-insensitive (UUIDs may come back upper-cased)
    expect(decryptFilename(encryptedFilename, filenameIV, masterKey, FILE_A.toUpperCase())).toBe(
      'report.pdf'
    );
    expect(() => decryptFilename(encryptedFilename, filenameIV, masterKey, FILE_B)).toThrow();
    expect(() => decryptFilename(encryptedFilename, filenameIV, masterKey)).toThrow();
  });

  it('legacy (unbound) filenames still decrypt without an id', () => {
    const { encryptedFilename, filenameIV } = encryptFilename('old.txt', masterKey);
    expect(decryptFilename(encryptedFilename, filenameIV, masterKey)).toBe('old.txt');
  });

  it('bound file key cannot be presented as another file key', () => {
    const fileKey = new Uint8Array(32).fill(9);
    const { encryptedFileKey, iv } = encryptFileKeyBound(fileKey, masterKey, FILE_A);
    expect(decryptFileKeyBound(encryptedFileKey, masterKey, iv, FILE_A)).toEqual(fileKey);
    expect(() => decryptFileKeyBound(encryptedFileKey, masterKey, iv, FILE_B)).toThrow();
    // Downgrade to the unbound path fails too
    expect(() => decryptFileKey(encryptedFileKey, masterKey, iv)).toThrow();
  });

  it('name and key bindings are domain-separated', () => {
    const fileKey = new Uint8Array(32).fill(1);
    const { encryptedFileKey, iv } = encryptFileKeyBound(fileKey, masterKey, FILE_A);
    // Same key/iv/id but "name" AAD must not open a "filekey" ciphertext
    expect(() => decryptFilename(encryptedFileKey, iv, masterKey, FILE_A)).toThrow();
  });

  it('only records with metadata_binding = 1 are treated as bound', () => {
    expect(boundFileId({ file_id: FILE_A, metadata_binding: METADATA_BINDING_V1 })).toBe(FILE_A);
    expect(boundFileId({ id: FILE_A, metadata_binding: 0 })).toBeUndefined();
    expect(boundFileId({ id: FILE_A })).toBeUndefined();
    expect(bindingId(FILE_A, 1)).toBe(FILE_A);
    expect(bindingId(FILE_A, undefined)).toBeUndefined();
  });
});
