import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NormalDownloadService } from '../normalDownloadService';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function head(size: number, status = 200) {
  fetchMock = vi.fn(async () => ({
    ok: status < 400,
    status,
    headers: new Headers({ 'content-length': String(size), 'accept-ranges': 'bytes' }),
  }));
  vi.stubGlobal('fetch', fetchMock);
}

describe('large normal downloads', () => {
  it('hand off to the browser via a link instead of buffering the file', async () => {
    head(4 * 1024 ** 3); // 4 GB
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });

    const res = await new NormalDownloadService().downloadFile('f1', 'big.iso');

    expect(res).toMatchObject({ success: true, fileName: 'big.iso' });
    // Only the HEAD probe was fetched; the body is never read into memory.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'HEAD' });
    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.getAttribute('href')).toMatch(/\/api\/v1\/files\/f1\/download$/);
    expect(clicked[0]!.download).toBe('big.iso');

    vi.advanceTimersByTime(1500);
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('surfaces auth errors from the HEAD probe before handing off', async () => {
    head(4 * 1024 ** 3, 401);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await expect(new NormalDownloadService().downloadFile('f1', 'big.iso')).rejects.toThrow('401');
    expect(click).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Buffered path (files at or under the 10 MB threshold)
// ---------------------------------------------------------------------------

type Resp = {
  ok: boolean;
  status: number;
  headers: Headers;
  body?: { getReader: () => ReadableStreamDefaultReader<Uint8Array> } | null;
  blob?: () => Promise<Blob>;
};

function streamBody(parts: Uint8Array[], failAfter?: number) {
  let i = 0;
  const releaseLock = vi.fn();
  return {
    releaseLock,
    body: {
      getReader: () =>
        ({
          read: async () => {
            if (failAfter !== undefined && i === failAfter) throw new Error('stream reset');
            return i < parts.length ? { done: false, value: parts[i++] } : { done: true, value: undefined };
          },
          releaseLock,
        }) as unknown as ReadableStreamDefaultReader<Uint8Array>,
    },
  };
}

function route(
  headers: Record<string, string>,
  get: (init: RequestInit, n: number) => Resp | Promise<Resp>
) {
  let gets = 0;
  fetchMock = vi.fn(async (_url: string, init: RequestInit = {}) => {
    if (init.method === 'HEAD') return { ok: true, status: 200, headers: new Headers(headers) };
    return get(init, gets++);
  });
  vi.stubGlobal('fetch', fetchMock);
}

const bytes = (...b: number[]) => new Uint8Array(b);
let saved: Blob[];

describe('buffered normal downloads', () => {
  beforeEach(() => {
    saved = [];
    URL.createObjectURL = vi.fn((b: Blob) => {
      saved.push(b);
      return 'blob:dl';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    localStorage.clear();
  });

  it('streams a ranged response, reports progress and saves the file', async () => {
    const { body, releaseLock } = streamBody([bytes(1, 2), bytes(3)]);
    route({ 'content-length': '3', 'accept-ranges': 'bytes', 'content-type': 'text/plain' }, (init) => {
      expect((init.headers as Record<string, string>).Range).toBe('bytes=0-2');
      return { ok: true, status: 206, headers: new Headers(), body };
    });
    const onProgress = vi.fn();
    const res = await new NormalDownloadService().downloadFile('f1', 'a.txt', { onProgress });

    expect(res).toMatchObject({ success: true, fileName: 'a.txt', size: 3 });
    expect(onProgress.mock.calls.at(-1)![0]).toEqual({ bytesDownloaded: 3, totalBytes: 3, progress: 100 });
    expect(saved).toHaveLength(1);
    expect(saved[0]!.size).toBe(3);
    expect(saved[0]!.type).toBe('text/plain');
    expect(releaseLock).toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:dl');
  });

  it('falls back to a plain GET when ranges are unsupported, and to blob() without a body', async () => {
    route({ 'content-length': '2' }, (init) => {
      expect(init.headers).toBeUndefined();
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        blob: async () => new Blob([bytes(7, 8)]),
      };
    });
    const onProgress = vi.fn();
    await new NormalDownloadService().downloadFile('f2', 'b.bin', { onProgress });
    expect(onProgress).toHaveBeenCalledWith({ bytesDownloaded: 2, totalBytes: 2, progress: 100 });
    expect(saved[0]!.size).toBe(2);
  });

  it('retries a failed range request and then succeeds', async () => {
    route({ 'content-length': '1', 'accept-ranges': 'bytes' }, (_init, n) =>
      n === 0
        ? { ok: false, status: 503, headers: new Headers() }
        : { ok: true, status: 200, headers: new Headers(), ...streamBody([bytes(9)]) }
    );
    const p = new NormalDownloadService().downloadFile('f3', 'c.bin');
    await vi.advanceTimersByTimeAsync(300);
    await expect(p).resolves.toMatchObject({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(3); // HEAD + 2 GETs
  });

  it('gives up after maxRetries and keeps resumable progress', async () => {
    route({ 'content-length': '4' }, () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      ...streamBody([bytes(1, 2), bytes(3, 4)], 1),
    }));
    const svc = new NormalDownloadService();
    const p = svc.downloadFile('f4', 'd.bin', { maxRetries: 2 });
    const assertion = expect(p).rejects.toThrow('stream reset');
    await vi.advanceTimersByTimeAsync(300 + 600);
    await assertion;
    expect(svc.getProgress('f4')).toMatchObject({ fileId: 'f4', totalSize: 4 });
    expect(svc.getProgress('f4')!.totalBytes).toBeGreaterThan(0);
    svc.clearProgress('f4');
    expect(svc.getProgress('f4')).toBeNull();
  });

  it('resumes a partial download with a Range from the bytes already held', async () => {
    const ranges: string[] = [];
    let first = true;
    route({ 'content-length': '4', 'accept-ranges': 'bytes' }, (init) => {
      ranges.push((init.headers as Record<string, string>).Range!);
      if (first) {
        first = false;
        return { ok: true, status: 206, headers: new Headers(), ...streamBody([bytes(1, 2), bytes(3, 4)], 1) };
      }
      return { ok: true, status: 206, headers: new Headers(), ...streamBody([bytes(3, 4)]) };
    });
    const svc = new NormalDownloadService();
    const p1 = svc.downloadFile('f5', 'e.bin', { maxRetries: 1 });
    const a1 = expect(p1).rejects.toThrow('stream reset');
    await vi.advanceTimersByTimeAsync(300);
    await a1;

    await expect(svc.downloadFile('f5', 'e.bin')).resolves.toMatchObject({ success: true });
    expect(ranges).toEqual(['bytes=0-3', 'bytes=2-3']);
    expect(saved.at(-1)!.size).toBe(4);
  });

  it('rejects a non-ok full download after its retries', async () => {
    route({ 'content-length': '1' }, () => ({ ok: false, status: 500, headers: new Headers() }));
    const p = new NormalDownloadService().downloadFile('f6', 'f.bin', { maxRetries: 1 });
    const assertion = expect(p).rejects.toThrow('Download failed: 500');
    await vi.advanceTimersByTimeAsync(300);
    await assertion;
  });

  it('formats byte sizes', () => {
    expect(NormalDownloadService.formatBytes(0)).toBe('0 B');
    expect(NormalDownloadService.formatBytes(1536)).toBe('1.5 KB');
    expect(NormalDownloadService.formatBytes(5 * 1024 ** 3)).toBe('5 GB');
  });
});
