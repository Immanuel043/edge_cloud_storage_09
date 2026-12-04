import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NormalUploadService, type ServerUploadStatus } from '../normalUploadService';
import { TransientUploadError } from '../../utils/uploadErrors';

type Handler = (chunkIndex: number, init: RequestInit) => Promise<Partial<Response>>;

const ok = (body: unknown = {}) =>
  Promise.resolve({ ok: true, status: 200, statusText: 'OK', json: async () => body });
const fail = (status: number, statusText = 'Error') =>
  Promise.resolve({ ok: false, status, statusText, json: async () => ({}) });

let fetchMock: ReturnType<typeof vi.fn>;
let chunkHandler: Handler;
let chunkCalls: number[];
let cancelCalls: string[];

function setup(totalChunks: number) {
  chunkCalls = [];
  cancelCalls = [];
  fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
    if (url.includes('/upload/init')) {
      return ok({
        upload_id: 'up1',
        storage_strategy: 'chunked',
        chunk_size: 1,
        total_chunks: totalChunks,
        recommended_concurrency: 2,
      });
    }
    if (url.includes('/upload/chunk/')) {
      const i = Number(new URL(url, 'http://x').searchParams.get('chunk_index'));
      chunkCalls.push(i);
      return chunkHandler(i, init);
    }
    if (url.includes('/upload/complete/')) return ok({ file_id: 'file-1' });
    if (url.includes('/upload/cancel/')) {
      cancelCalls.push(url);
      return ok();
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
}

function service() {
  const s = new NormalUploadService();
  // Keep back-off real but tiny.
  (s as unknown as { retryDelay: number }).retryDelay = 1;
  return s;
}

const file = (n: number) => new File([new Uint8Array(n)], 'f.bin');

beforeEach(() => {
  chunkHandler = () => ok({ success: true });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('normal chunk upload retries', () => {
  it('uploads every chunk and completes', async () => {
    setup(5);
    await expect(service().uploadFile(file(5))).resolves.toMatchObject({ file_id: 'file-1' });
    expect([...chunkCalls].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it('retries a transient 503 and then succeeds', async () => {
    setup(1);
    let n = 0;
    chunkHandler = () => (n++ < 2 ? fail(503, 'Busy') : ok());
    await expect(service().uploadFile(file(1))).resolves.toMatchObject({ file_id: 'file-1' });
    expect(chunkCalls).toEqual([0, 0, 0]);
  });

  it.each([400, 404, 409, 413, 507])(
    'fails the upload on HTTP %i without retrying or re-queueing',
    async (status) => {
      setup(6);
      chunkHandler = (i) => (i === 0 ? fail(status) : ok());
      await expect(service().uploadFile(file(6))).rejects.toMatchObject({ status });
      // Chunk 0 tried once; the other worker stopped instead of draining the queue.
      expect(chunkCalls.filter((i) => i === 0)).toHaveLength(1);
      expect(chunkCalls.length).toBeLessThan(6);
      // A permanent failure destroys the server session.
      expect(cancelCalls).toEqual([expect.stringContaining('/upload/cancel/up1')]);
    }
  );

  it('a 401 fails at once and raises the session-expired prompt', async () => {
    setup(3);
    const expired = vi.fn();
    window.addEventListener('auth:session-expired', expired);
    chunkHandler = () => fail(401, 'Unauthorized');
    await expect(service().uploadFile(file(3))).rejects.toMatchObject({ status: 401 });
    expect(expired).toHaveBeenCalled();
    expect(chunkCalls.length).toBeLessThanOrEqual(2); // one per worker at most
    window.removeEventListener('auth:session-expired', expired);
  });

  it('gives up on a persistent 503 with a transient error and keeps the session', async () => {
    setup(1);
    chunkHandler = () => fail(503, 'Busy');
    const err = await service()
      .uploadFile(file(1))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientUploadError);
    expect(err).toMatchObject({ status: 503 });
    expect(chunkCalls).toEqual([0, 0, 0, 0]); // 1 try + 3 retries, then stop
    expect(cancelCalls).toEqual([]);
  });

  it('a network drop keeps the session for resume', async () => {
    setup(1);
    chunkHandler = () => Promise.reject(new TypeError('Failed to fetch'));
    await expect(service().uploadFile(file(1))).rejects.toThrow('Internet connection lost');
    expect(chunkCalls).toHaveLength(4);
    expect(cancelCalls).toEqual([]);
  });

  it('cancelling stops further chunk requests and the retry back-off', async () => {
    setup(10);
    const controller = new AbortController();
    chunkHandler = (i, init) => {
      if (i === 1) controller.abort();
      if (init.signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
      return fail(503, 'Busy'); // would otherwise retry
    };
    await expect(
      service().uploadFile(file(10), { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    const callsAtAbort = chunkCalls.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(chunkCalls.length).toBe(callsAtAbort);
    expect(callsAtAbort).toBeLessThan(10);
    expect(cancelCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Init, direct upload, completion, status and resume
// ---------------------------------------------------------------------------

type Route = (url: string, init: RequestInit) => Promise<Partial<Response>> | undefined;

function routes(handler: Route) {
  const calls: string[] = [];
  fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url.replace(/^.*\/api\/v1/, '')}`);
    const r = handler(url, init);
    if (r) return r;
    if (url.includes('/upload/cancel/')) return ok();
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

describe('normal upload lifecycle', () => {
  it.each([
    [{ detail: 'Quota exceeded' }, 'Quota exceeded'],
    [{ detail: [{ msg: 'bad name' }, { msg: 'bad size' }] }, 'bad name, bad size'],
    [{}, 'Failed to initialize upload'],
  ])('reports init errors from %o', async (body, message) => {
    routes((url) =>
      url.includes('/upload/init')
        ? Promise.resolve({ ok: false, status: 400, json: async () => body })
        : undefined
    );
    await expect(service().uploadFile(file(1), { folderId: 'fold' })).rejects.toThrow(message);
    expect(fetchMock.mock.calls[0]![0]).toContain('folder_id=fold');
  });

  it('uploads small files directly with progress and a session callback', async () => {
    const calls = routes((url) => {
      if (url.includes('/upload/init'))
        return ok({ upload_id: 'd1', storage_strategy: 'single', chunk_size: 0, total_chunks: 1 });
      if (url.includes('/upload/direct/d1')) return ok({ stored: true });
      if (url.includes('/upload/complete/d1')) return ok({ file_id: 'fd' });
      return undefined;
    });
    const onProgress = vi.fn();
    const onSessionCreated = vi.fn();
    const res = await service().uploadFile(file(4), { onProgress, onSessionCreated });
    expect(res).toEqual({ file_id: 'fd', serverUploadId: 'd1' });
    expect(onSessionCreated).toHaveBeenCalledWith('d1', 0, 1, 'single');
    expect(calls).toEqual(['POST /upload/init?file_name=f.bin&file_size=4', 'POST /upload/direct/d1', 'POST /upload/complete/d1']);
    expect(onProgress.mock.calls.map((c) => c[0].chunksUploaded)).toEqual([0, 1]);
    expect(onProgress.mock.calls.at(-1)![0]).toMatchObject({ progress: 100, totalChunks: 1 });
  });

  it.each([
    [() => fail(500, 'Server Error'), 'Upload failed: Server Error', true],
    [() => Promise.reject(new TypeError('Load failed')), 'Internet connection lost', false],
  ])('direct upload failure %#', async (direct, message, cancels) => {
    const calls = routes((url) => {
      if (url.includes('/upload/init'))
        return ok({ upload_id: 'd2', storage_strategy: 'inline', chunk_size: 0, total_chunks: 1 });
      if (url.includes('/upload/direct/')) return direct();
      return undefined;
    });
    const onError = vi.fn();
    await expect(service().uploadFile(file(2), { onError })).rejects.toThrow(message);
    expect(onError).toHaveBeenCalled();
    expect(calls.some((c) => c.includes('/upload/cancel/d2'))).toBe(cancels);
  });

  it('reports the server detail when completion fails', async () => {
    routes((url) => {
      if (url.includes('/upload/init'))
        return ok({ upload_id: 'c1', storage_strategy: 'chunked', chunk_size: 1, total_chunks: 1 });
      if (url.includes('/upload/chunk/')) return ok();
      if (url.includes('/upload/complete/'))
        return Promise.resolve({ ok: false, status: 409, json: async () => ({ detail: 'hash mismatch' }) });
      return undefined;
    });
    await expect(service().uploadFile(file(1))).rejects.toThrow('hash mismatch');
  });

  it('tracks the upload while it runs and reports chunk progress', async () => {
    const svc = service();
    let seen: unknown;
    routes((url) => {
      if (url.includes('/upload/init'))
        return ok({ upload_id: 'p1', storage_strategy: 'chunked', chunk_size: 1, total_chunks: 2 });
      if (url.includes('/upload/chunk/')) {
        seen = svc.getUploadStatus('p1');
        return ok();
      }
      if (url.includes('/upload/complete/')) return ok({ file_id: 'fp' });
      return undefined;
    });
    const onChunkComplete = vi.fn();
    const onProgress = vi.fn();
    await svc.uploadFile(file(2), { concurrency: 1, onChunkComplete, onProgress });
    expect(seen).toMatchObject({ uploadId: 'p1', totalChunks: 2 });
    expect(svc.getUploadStatus('p1')).toBeUndefined();
    expect(onChunkComplete.mock.calls).toEqual([
      [0, 1, 2],
      [1, 2, 2],
    ]);
    expect(onProgress.mock.calls.at(-1)![0]).toMatchObject({ chunksUploaded: 2, totalChunks: 2, progress: 100 });
    expect(svc.cancelUpload('p1')).toBe(false);
  });

  it.each([
    [() => ok({ upload_id: 's1', missing_chunks: [] }), { upload_id: 's1', missing_chunks: [] }],
    [() => fail(404), null],
    [() => fail(403), null],
    [() => fail(503), 'unknown'],
    [() => Promise.reject(new TypeError('Failed to fetch')), 'unknown'],
  ])('getServerUploadStatus %#', async (respond, expected) => {
    routes((url) => (url.includes('/upload/status/s1') ? respond() : undefined));
    await expect(service().getServerUploadStatus('s1')).resolves.toEqual(expected);
  });

  const status = (over: Partial<ServerUploadStatus> = {}): ServerUploadStatus => ({
    upload_id: 'r1',
    status: 'uploading',
    strategy: 'chunked',
    file_name: 'f.bin',
    file_size: 4,
    chunk_size: 1,
    total_chunks: 4,
    uploaded_chunks: [0, 1],
    missing_chunks: [2, 3],
    progress: 50,
    recommended_concurrency: 4,
    ...over,
  });

  it('resume uploads only the missing chunks, then completes', async () => {
    const chunks: string[] = [];
    routes((url) => {
      if (url.includes('/upload/chunk/r1')) {
        chunks.push(new URL(url, 'http://x').searchParams.get('chunk_index')!);
        return ok();
      }
      if (url.includes('/upload/complete/r1')) return ok({ file_id: 'fr' });
      return undefined;
    });
    const onProgress = vi.fn();
    await expect(service().resumeUpload(file(4), 'r1', status(), { onProgress })).resolves.toEqual({
      file_id: 'fr',
      serverUploadId: 'r1',
    });
    expect(chunks.sort()).toEqual(['2', '3']);
    expect(onProgress.mock.calls[0]![0]).toMatchObject({ progress: 50, chunksUploaded: 2 });
  });

  it('resume with nothing missing just completes; a direct one re-uploads', async () => {
    const calls = routes((url) => {
      if (url.includes('/upload/complete/')) return ok({ file_id: 'fr' });
      if (url.includes('/upload/direct/r1')) return ok();
      return undefined;
    });
    await service().resumeUpload(file(4), 'r1', status({ uploaded_chunks: [0, 1, 2, 3], missing_chunks: [] }));
    expect(calls).toEqual(['POST /upload/complete/r1']);

    calls.length = 0;
    await service().resumeUpload(file(4), 'r1', status({ strategy: 'single', progress: 0 }));
    expect(calls).toEqual(['POST /upload/direct/r1', 'POST /upload/complete/r1']);

    calls.length = 0;
    await service().resumeUpload(file(4), 'r1', status({ strategy: 'single', progress: 100 }));
    expect(calls).toEqual(['POST /upload/complete/r1']);
  });

  it('a failed resume keeps the session unless the user cancelled', async () => {
    let calls = routes((url) => (url.includes('/upload/chunk/') ? fail(413) : undefined));
    const onError = vi.fn();
    await expect(service().resumeUpload(file(4), 'r1', status(), { onError })).rejects.toMatchObject({
      status: 413,
    });
    expect(onError).toHaveBeenCalled();
    expect(calls.some((c) => c.includes('/cancel/'))).toBe(false);

    const controller = new AbortController();
    controller.abort();
    calls = routes(() => undefined);
    await expect(
      service().resumeUpload(file(4), 'r1', status(), { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual(['DELETE /upload/cancel/r1']);
  });

  it('formats sizes and speeds', () => {
    expect(NormalUploadService.formatBytes(0)).toBe('0 B');
    expect(NormalUploadService.formatBytes(2048)).toBe('2 KB');
    expect(NormalUploadService.formatSpeed(1024 ** 2)).toBe('1 MB/s');
  });
});
