import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  deriveKeyArgon2id,
  deriveKeyArgon2idWithParams,
  normalizeArgon2Params,
  ZK_CONSTANTS_V2,
} from '../zkCryptoV2';

type HashOpts = { mem: number; time: number; parallelism: number };

// zkCryptoV2 caches the global argon2 object after first use, so install one
// stable stub and swap its implementation per test.
const hash = vi.fn<(o: HashOpts) => Promise<{ hash: ArrayBuffer; hashHex: string }>>();
(window as unknown as { argon2: unknown }).argon2 = { hash, ArgonType: { Argon2id: 2 } };

function installArgon2(impl: (o: HashOpts) => Promise<{ hash: ArrayBuffer; hashHex: string }>) {
  hash.mockReset();
  hash.mockImplementation(impl);
  return hash;
}

// Fake KDF output that depends on the memory parameter, like real Argon2id.
const fakeHash = async (o: HashOpts) => {
  const out = new Uint8Array(32).fill(o.mem % 251);
  return { hash: out.buffer, hashHex: '' };
};

describe('Argon2id parameter handling', () => {
  beforeEach(() => {
    Object.defineProperty(window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36',
      configurable: true,
    });
  });

  it('uses the stored memory cost exactly on login', async () => {
    const hash = installArgon2(fakeHash);
    await deriveKeyArgon2id('pw', new Uint8Array(32), { memory: 32768 });
    expect(hash).toHaveBeenCalledTimes(1);
    expect(hash.mock.calls[0]![0].mem).toBe(32768);
  });

  it('does not silently fall back to lower memory when params are stored', async () => {
    const hash = installArgon2(async () => {
      throw new Error('memory allocation failed');
    });
    await expect(
      deriveKeyArgon2id('pw', new Uint8Array(32), { memory: 65536 })
    ).rejects.toThrow(/Argon2id failed/);
    expect(hash).toHaveBeenCalledTimes(1);
  });

  it('reports the memory actually used after a registration fallback', async () => {
    installArgon2(async (o) => {
      if (o.mem > 32768) throw new Error('memory allocation failed');
      return fakeHash(o);
    });
    const res = await deriveKeyArgon2idWithParams('pw', new Uint8Array(32));
    expect(res.memory).toBe(32768);
    expect(res.iterations).toBe(ZK_CONSTANTS_V2.ARGON2_ITERATIONS);
  });

  it('normalizes legacy/invalid server params', () => {
    expect(normalizeArgon2Params({ iterations: 600000, memory: null })).toEqual({
      iterations: ZK_CONSTANTS_V2.ARGON2_ITERATIONS,
      parallelism: ZK_CONSTANTS_V2.ARGON2_PARALLELISM,
    });
    expect(normalizeArgon2Params({ iterations: 4, memory: 32768, parallelism: 2 })).toEqual({
      iterations: 4,
      memory: 32768,
      parallelism: 2,
    });
    // A weak 1-pass count is never honoured; the default is used instead.
    expect(normalizeArgon2Params({ iterations: 1, memory: 65536 }).iterations).toBe(
      ZK_CONSTANTS_V2.ARGON2_ITERATIONS
    );
    expect(normalizeArgon2Params({ iterations: 3, memory: 16384 }).memory).toBe(16384);
    expect(() => normalizeArgon2Params({ iterations: 3, memory: 8 })).toThrow(/weak Argon2id/);
    expect(() => normalizeArgon2Params({ iterations: 3, memory: 16383 })).toThrow(
      /weak Argon2id/
    );
  });
});
