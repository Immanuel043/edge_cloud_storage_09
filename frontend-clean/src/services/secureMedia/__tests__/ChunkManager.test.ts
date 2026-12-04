import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const zk = vi.hoisted(() => ({
  prepareFileForDecryption: vi.fn(),
  decryptFileChunk: vi.fn(),
}));
const pool = vi.hoisted(() => ({
  init: vi.fn(),
  decryptChunk: vi.fn(),
}));

vi.mock('../../zkEncryptionService', () => zk);
vi.mock('../../zkDecryptWorkerPool', () => ({ getWorkerPool: () => pool }));

import ChunkManager from '../ChunkManager';
import { ZK_SERVICE_URL } from '../../../config/constants';

const meta = (over = {}) => ({
  encrypted_file_key: 'efk',
  file_key_iv: 'iv',
  file_size: 1000,
  chunk_size: 300,
  ...over,
});

const okResponse = (bytes: number[]) =>
  ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array(bytes).buffer }) as Response;

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  zk.prepareFileForDecryption.mockReset().mockImplementation(() => new Uint8Array(32).fill(7));
  // "decrypt" = add 1 to every byte, so results are checkable
  zk.decryptFileChunk
    .mockReset()
    .mockImplementation((c: Uint8Array) => c.map((b) => b + 1));
  pool.init.mockReset().mockResolvedValue(undefined);
  pool.decryptChunk
    .mockReset()
    .mockImplementation(async (c: Uint8Array) => ({ decryptedChunk: c.map((b) => b + 2) }));
  fetchMock = vi.fn(async (url: string) => {
    const i = Number(url.split('/').pop());
    return okResponse([i, i]);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function ready(over = {}, opts = {}) {
  const cm = new ChunkManager('file-1', meta(over), opts);
  await cm.init();
  return cm;
}

describe('init', () => {
  it.each([
    [{ encrypted_file_key: '' }, 'Missing encrypted_file_key'],
    [{ file_key_iv: '' }, 'Missing file_key_iv'],
    [{ file_size: 0 }, 'Invalid or missing file_size'],
  ])('rejects bad metadata %o', async (over, msg) => {
    await expect(new ChunkManager('f', meta(over)).init()).rejects.toThrow(msg);
  });

  it('wraps file-key decryption failures', async () => {
    zk.prepareFileForDecryption.mockImplementation(() => {
      throw new Error('locked');
    });
    await expect(new ChunkManager('f', meta()).init()).rejects.toThrow(
      'Failed to decrypt file key: locked'
    );
  });

  it('binds the file key to the file id only for bound metadata', async () => {
    await ready({ metadata_binding: 1 });
    expect(zk.prepareFileForDecryption).toHaveBeenLastCalledWith('efk', 'iv', 'file-1');
    await ready();
    expect(zk.prepareFileForDecryption).toHaveBeenLastCalledWith('efk', 'iv', undefined);
  });

  it('computes chunk count and falls back to main-thread decryption without a pool', async () => {
    pool.init.mockRejectedValue(new Error('no workers'));
    const cm = await ready();
    expect(cm.getStats()).toEqual({
      fileId: 'file-1',
      totalChunks: 4,
      chunkSize: 300,
      cachedChunks: 0,
      pendingFetches: 0,
      hasFileKey: true,
    });
    expect(Array.from(await cm.getChunk(2))).toEqual([3, 3]);
  });

  it('uses the default chunk size when metadata has none', () => {
    const cm = new ChunkManager('f', meta({ chunk_size: undefined, file_size: 1 }));
    expect(cm.getStats().chunkSize).toBe(64 * 1024 * 1024);
  });
});

describe('getChunk', () => {
  it('fetches with credentials and decrypts in the worker pool with the file id', async () => {
    const cm = await ready();
    expect(Array.from(await cm.getChunk(1))).toEqual([3, 3]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${ZK_SERVICE_URL}/api/v1/zk/files/file-1/chunk/1`);
    expect(init).toMatchObject({ credentials: 'include' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(pool.decryptChunk.mock.calls[0]!.slice(2)).toEqual([1, 'file-1']);
  });

  it('falls back to the main thread when the worker fails', async () => {
    pool.decryptChunk.mockRejectedValue(new Error('worker crashed'));
    const cm = await ready();
    expect(Array.from(await cm.getChunk(0))).toEqual([1, 1]);
    expect(zk.decryptFileChunk.mock.calls[0]!.slice(2)).toEqual(['file-1', 0]);
  });

  it('decrypts on the main thread when the pool is disabled', async () => {
    const cm = await ready({}, { useWorkerPool: false });
    await cm.getChunk(0);
    expect(pool.init).not.toHaveBeenCalled();
    expect(zk.decryptFileChunk).toHaveBeenCalled();
  });

  it('serves repeats from cache and shares in-flight fetches', async () => {
    const cm = await ready();
    const [a, b] = await Promise.all([cm.getChunk(1), cm.getChunk(1)]);
    expect(a).toBe(b);
    await cm.getChunk(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cm.getStats().cachedChunks).toBe(1);
  });

  it('evicts least-recently-used chunks beyond the cache size', async () => {
    const cm = await ready({ file_size: 10_000 }, { cacheSize: 2 });
    await cm.getChunk(0);
    await cm.getChunk(1);
    await cm.getChunk(0); // 0 is now most recent
    await cm.getChunk(2); // evicts 1
    expect(cm.getStats().cachedChunks).toBe(2);
    await cm.getChunk(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await cm.getChunk(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reports HTTP errors and does not cache them', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 } as Response);
    const cm = await ready();
    await expect(cm.getChunk(3)).rejects.toThrow('Failed to fetch chunk 3: HTTP 404');
    expect(cm.getStats()).toMatchObject({ cachedChunks: 0, pendingFetches: 0 });
  });

  it('re-decrypts a cleared file key before fetching', async () => {
    const cm = await ready();
    cm.fileKey = null;
    await cm.getChunk(0);
    expect(zk.prepareFileForDecryption).toHaveBeenCalledTimes(2);
  });

  it('explains when the file key cannot be re-decrypted', async () => {
    const cm = await ready();
    cm.fileKey = new Uint8Array(3);
    zk.prepareFileForDecryption.mockImplementation(() => {
      throw new Error('session locked');
    });
    await expect(cm.getChunk(0)).rejects.toThrow('re-decryption failed: session locked');
  });

  it('fails if the key is wiped while the fetch is in flight', async () => {
    const cm = await ready();
    fetchMock.mockImplementationOnce(async () => {
      cm.fileKey = null;
      return okResponse([1]);
    });
    await expect(cm.getChunk(0)).rejects.toThrow('Invalid file key after fetch');
  });

  it('fails once destroyed, including mid-fetch', async () => {
    const cm = await ready();
    fetchMock.mockImplementationOnce(async () => {
      cm.isDestroyed = true;
      return okResponse([1]);
    });
    await expect(cm.getChunk(0)).rejects.toThrow('destroyed during fetch');
    cm.destroy();
    await expect(cm.getChunk(1)).rejects.toThrow('has been destroyed');
    expect(() => cm._ensureFileKey()).toThrow('has been destroyed');
    expect(cm.getStats().hasFileKey).toBe(false);
  });

  it('passes an explicit abort signal through', async () => {
    const cm = await ready();
    const ctl = new AbortController();
    await cm.getChunk(0, ctl.signal);
    expect(fetchMock.mock.calls[0]![1].signal).toBe(ctl.signal);
  });
});

describe('getChunks / prefetch / ranges', () => {
  it('concatenates a run of chunks, clamped to the file', async () => {
    const cm = await ready();
    const all = await cm.getChunks(1, 10);
    expect(Array.from(all)).toEqual([3, 3, 4, 4, 5, 5]);
  });

  it('prefetches only missing, in-range chunks and swallows errors', async () => {
    const cm = await ready();
    await cm.getChunk(0);
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 } as Response);
    await expect(cm.prefetch([-1, 0, 1, 2, 9])).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.map((c) => c[0].split('/').pop())).toEqual(['1', '2']);
  });

  it('maps byte ranges to chunk indices within the file', async () => {
    const cm = await ready();
    expect(cm.getChunkIndicesForRange(0, 0)).toEqual([0]);
    expect(cm.getChunkIndicesForRange(299, 601)).toEqual([0, 1, 2]);
    expect(cm.getChunkIndicesForRange(500, 5000)).toEqual([1, 2, 3]);
  });
});

describe('abort / clear', () => {
  it('abort cancels the in-flight signal and issues a fresh one', async () => {
    const cm = await ready();
    let signal!: AbortSignal;
    fetchMock.mockImplementationOnce(
      (_: string, init: RequestInit) =>
        new Promise((_, reject) => {
          signal = init.signal!;
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );
    const p = cm.getChunk(0);
    await vi.waitFor(() => expect(signal).toBeDefined());
    cm.abort();
    await expect(p).rejects.toThrow('aborted');
    expect(signal.aborted).toBe(true);
    await cm.getChunk(1);
    expect(fetchMock.mock.calls[1]![1].signal.aborted).toBe(false);
  });

  it('clear zeroes cached chunks and the file key', async () => {
    const cm = await ready();
    const chunk = await cm.getChunk(1);
    const key = cm.fileKey!;
    cm.clear();
    expect(Array.from(chunk)).toEqual([0, 0]);
    expect(Array.from(key).every((b) => b === 0)).toBe(true);
    expect(cm.getStats()).toMatchObject({ cachedChunks: 0, hasFileKey: false });
  });
});
