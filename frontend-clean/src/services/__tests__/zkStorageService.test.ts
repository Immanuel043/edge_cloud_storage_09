import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const zk = vi.hoisted(() => ({
  isZKSessionUnlocked: vi.fn(),
  prepareFileForDecryption: vi.fn(),
  decryptFileChunk: vi.fn(),
}));
const pool = vi.hoisted(() => ({ init: vi.fn(), decryptChunk: vi.fn() }));
vi.mock('../zkEncryptionService', () => zk);
vi.mock('../zkDecryptWorkerPool', () => ({ getWorkerPool: () => pool }));

import { previewSafeMimeType, zkStorageService } from '../zkStorageService';
import { ZK_SERVICE_URL } from '../../config/constants';

const meta = (over = {}) => ({
  encrypted_file_key: 'efk',
  file_key_iv: 'iv',
  file_size: 25,
  chunk_size: 10,
  mime_type: 'text/plain',
  ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;
let blobParts: unknown[][];

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  zk.isZKSessionUnlocked.mockReset().mockReturnValue(true);
  zk.prepareFileForDecryption.mockReset().mockReturnValue(new Uint8Array(32));
  zk.decryptFileChunk.mockReset().mockImplementation((c: Uint8Array) => c.map((b) => b + 100));
  pool.init.mockReset().mockResolvedValue(undefined);
  pool.decryptChunk
    .mockReset()
    .mockImplementation(async (c: Uint8Array) => ({ decryptedChunk: c.map((b) => b + 50) }));
  fetchMock = vi.fn(async (url: string) => {
    const i = Number(url.split('/').pop());
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([i]).buffer } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  blobParts = [];
  const RealBlob = Blob;
  // Record each Blob's bytes per part; a part that is itself a recorded Blob
  // (per-chunk Blobs assembled into the file) is expanded to its own parts.
  const recorded = new WeakMap<Blob, number[][]>();
  vi.stubGlobal(
    'Blob',
    class extends RealBlob {
      constructor(parts: BlobPart[] = [], opts?: BlobPropertyBag) {
        super(parts, opts);
        const flat = parts.flatMap((p) =>
          p instanceof RealBlob && recorded.has(p) ? recorded.get(p)! : [Array.from(p as Uint8Array)]
        );
        recorded.set(this, flat);
        blobParts.push(flat);
      }
    }
  );
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('downloadZKFile', () => {
  it('refuses when the session is locked', async () => {
    zk.isZKSessionUnlocked.mockReturnValue(false);
    await expect(zkStorageService.downloadZKFile('f', 'a.txt', meta())).rejects.toThrow('locked');
  });

  it('downloads and decrypts chunks in order, saves via a link and reports progress', async () => {
    vi.useFakeTimers();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const events: string[] = [];
    window.addEventListener('downloadProgress', (e: Event) => {
      events.push(String((e as CustomEvent).detail.progress));
    });
    const onProgress = vi.fn();

    const res = await zkStorageService.downloadZKFile('f1', 'a.txt', meta({ metadata_binding: 1 }), onProgress);

    expect(res).toEqual({ success: true, fileName: 'a.txt', size: 25 });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([0, 1, 2].map((i) => `${ZK_SERVICE_URL}/api/v1/zk/files/f1/chunk/${i}`));
    expect(zk.prepareFileForDecryption).toHaveBeenCalledWith('efk', 'iv', 'f1');
    expect(zk.decryptFileChunk.mock.calls.map((c) => c.slice(2))).toEqual([
      ['f1', 0],
      ['f1', 1],
      ['f1', 2],
    ]);
    expect(blobParts.at(-1)).toEqual([[100], [101], [102]]);
    expect(click).toHaveBeenCalled();
    expect(onProgress.mock.calls.map((c) => c[0].currentStage)).toEqual([
      'downloading',
      'decrypting',
      'downloading',
      'decrypting',
      'downloading',
      'decrypting',
      'completed',
    ]);
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.slice(-3).map(Number).map(Math.round)).toEqual([33, 67, 100]);

    vi.advanceTimersByTime(10_000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('retries a failing chunk with backoff, then succeeds', async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Busy' } as Response)
      .mockRejectedValueOnce(new Error('network'));
    const p = zkStorageService.downloadZKFile('f', 'a', meta({ file_size: 5 }));
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(p).resolves.toMatchObject({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up after three retries of a transient failure', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue({ ok: false, status: 503, statusText: 'Busy' } as Response);
    const p = zkStorageService.downloadZKFile('f', 'a', meta({ file_size: 5 }));
    const assertion = expect(p).rejects.toThrow('Failed to download chunk 0 after 3 retries: HTTP 503');
    await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([401, 403, 404])('does not retry a permanent HTTP %i', async (status) => {
    const expired = vi.fn();
    window.addEventListener('auth:session-expired', expired);
    fetchMock.mockResolvedValue({ ok: false, status, statusText: 'Nope' } as Response);
    await expect(zkStorageService.downloadZKFile('f', 'a', meta({ file_size: 5 }))).rejects.toThrow(
      `Failed to download chunk 0: HTTP ${status}`
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // A 401 raises the app-wide session-expired prompt.
    expect(expired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    window.removeEventListener('auth:session-expired', expired);
  });

  it('reports authentication failures as corruption, other errors as-is', async () => {
    zk.decryptFileChunk.mockImplementationOnce(() => {
      throw new Error('Decryption failed: tag mismatch');
    });
    await expect(zkStorageService.downloadZKFile('f', 'a', meta())).rejects.toThrow(
      'File corruption detected in chunk 0'
    );
    zk.decryptFileChunk.mockImplementationOnce(() => {
      throw new Error('bad input');
    });
    await expect(zkStorageService.downloadZKFile('f', 'a', meta())).rejects.toThrow(
      'Failed to decrypt chunk 0: bad input'
    );
  });
});

describe('downloadZKFileStreaming', () => {
  it('decrypts all chunks in the worker pool and assembles them in index order', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    // Finish out of order: chunk 0 resolves last.
    pool.decryptChunk.mockImplementation(async (c: Uint8Array, _k: Uint8Array, i: number) => {
      await new Promise((r) => setTimeout(r, i === 0 ? 20 : 0));
      return { decryptedChunk: c.map((b) => b + 50) };
    });
    const onProgress = vi.fn();
    const res = await zkStorageService.downloadZKFileStreaming('f2', 'b.bin', meta({ mime_type: undefined }), onProgress);
    expect(res).toEqual({ success: true, fileName: 'b.bin', size: 25 });
    expect(pool.init).toHaveBeenCalled();
    expect(pool.decryptChunk.mock.calls.map((c) => [c[2], c[3]])).toEqual([
      [0, 'f2'],
      [1, 'f2'],
      [2, 'f2'],
    ]);
    expect(blobParts.at(-1)).toEqual([[50], [51], [52]]);
    expect(onProgress.mock.calls.at(-1)![0].currentStage).toBe('completed');
  });

  it('keeps at most 4 chunk requests in flight', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async (url: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      const i = Number(url.split('/').pop());
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([i]).buffer } as Response;
    });
    pool.decryptChunk.mockImplementation(async (c: Uint8Array) => ({ decryptedChunk: c }));
    // 20 chunks of 1 byte.
    await zkStorageService.downloadZKFileStreaming('f', 'big.bin', meta({ file_size: 20, chunk_size: 1 }));
    expect(fetchMock).toHaveBeenCalledTimes(20);
    expect(peak).toBe(4);
    expect(blobParts.at(-1)).toEqual(Array.from({ length: 20 }, (_, i) => [i]));
  });

  it('stops requesting chunks after one fails for good', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const i = Number(url.split('/').pop());
      if (i === 0) return { ok: false, status: 404, statusText: 'Not Found' } as Response;
      await new Promise((r) => setTimeout(r, 5));
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([i]).buffer } as Response;
    });
    pool.decryptChunk.mockImplementation(async (c: Uint8Array) => ({ decryptedChunk: c }));
    await expect(
      zkStorageService.downloadZKFileStreaming('f', 'big.bin', meta({ file_size: 20, chunk_size: 1 }))
    ).rejects.toThrow('ZK streaming download failed: Failed to download chunk 0: HTTP 404');
    // Only the first window was requested; the other 16 chunks never were.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // The siblings' in-flight requests were aborted.
    const signals = fetchMock.mock.calls.map((c) => (c[1] as RequestInit).signal);
    expect(signals.every((sig) => sig?.aborted)).toBe(true);
  });

  it('refuses when locked and wraps failures', async () => {
    zk.isZKSessionUnlocked.mockReturnValueOnce(false);
    await expect(zkStorageService.downloadZKFileStreaming('f', 'a', meta())).rejects.toThrow('locked');
    pool.decryptChunk.mockRejectedValue(new Error('worker died'));
    await expect(zkStorageService.downloadZKFileStreaming('f', 'a', meta())).rejects.toThrow(
      'ZK streaming download failed: worker died'
    );
  });
});

describe('previewZKFile', () => {
  it('returns a blob URL with the decrypted content', async () => {
    const onProgress = vi.fn();
    const res = await zkStorageService.previewZKFile('f3', meta(), onProgress);
    expect(res.blobUrl).toBe('blob:mock');
    expect(res.mimeType).toBe('text/plain');
    expect(blobParts.at(-1)).toEqual([[100], [101], [102]]);
    expect(onProgress.mock.calls.at(-1)![0]).toEqual({ stage: 'complete', progress: 100 });
    expect(zk.prepareFileForDecryption).toHaveBeenCalledWith('efk', 'iv', undefined);
  });

  it('never types the decrypted blob as markup or script', async () => {
    // A blob: URL has the app origin; an HTML-typed one would run script if framed.
    const res = await zkStorageService.previewZKFile('f3', meta({ mime_type: 'text/html' }));
    expect(res.blob?.type).toBe('text/plain');
  });

  it.each([
    ['text/html', 'text/plain'],
    ['TEXT/HTML; charset=utf-8', 'text/plain'],
    ['application/xhtml+xml', 'text/plain'],
    ['application/xml', 'text/plain'],
    ['text/javascript', 'text/plain'],
    ['image/svg+xml', 'image/svg+xml'],
    ['application/pdf', 'application/pdf'],
    ['image/png', 'image/png'],
    ['text/markdown', 'text/markdown'],
    ['', 'application/octet-stream'],
    [undefined, 'application/octet-stream'],
    ['not a mime', 'application/octet-stream'],
  ])('previewSafeMimeType(%o) is %s', (input, expected) => {
    expect(previewSafeMimeType(input)).toBe(expected);
  });

  it.each([
    [{ encrypted_file_key: '' }, 'Missing encrypted_file_key'],
    [{ file_key_iv: '' }, 'Missing file_key_iv'],
  ])('validates metadata %o', async (over, msg) => {
    await expect(zkStorageService.previewZKFile('f', meta(over))).rejects.toThrow(msg);
  });

  it('refuses when locked and wraps decryption errors', async () => {
    zk.isZKSessionUnlocked.mockReturnValueOnce(false);
    await expect(zkStorageService.previewZKFile('f', meta())).rejects.toThrow('locked');
    zk.decryptFileChunk.mockImplementationOnce(() => {
      throw new Error('tag mismatch');
    });
    await expect(zkStorageService.previewZKFile('f', meta())).rejects.toThrow(
      'ZK preview failed: tag mismatch'
    );
  });
});
