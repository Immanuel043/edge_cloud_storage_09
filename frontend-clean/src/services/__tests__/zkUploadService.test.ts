import { File as NodeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const zk = vi.hoisted(() => ({
  encryptFileChunkV2: vi.fn((bytes: Uint8Array) => bytes),
  prepareFileForEncryption: vi.fn(),
  encryptFilename: vi.fn(),
}));
vi.mock('../zkEncryptionService', () => zk);
const thumbs = vi.hoisted(() => ({
  generateEncryptedThumbnail: vi.fn(),
  supportsThumbnail: vi.fn(() => false),
}));
vi.mock('../../utils/zkThumbnails', () => thumbs);

import { ZKUploadService } from '../zkUploadService';

type Handler = (chunkIndex: number, init: RequestInit) => Promise<Partial<Response>>;

const ok = (body: unknown = {}) =>
  Promise.resolve({ ok: true, status: 200, statusText: 'OK', json: async () => body });
const fail = (status: number, statusText = 'Error') =>
  Promise.resolve({ ok: false, status, statusText, json: async () => ({}) });

let chunkHandler: Handler;
let chunkCalls: number[];
let completeCalls: number;

function setup(svc: ZKUploadService, totalChunks: number) {
  chunkCalls = [];
  completeCalls = 0;
  vi.spyOn(svc, 'initUpload').mockResolvedValue({
    upload_id: 'zk-up',
    file_id: 'zk-file',
    storage_strategy: 'chunked',
    chunk_size: 1,
    total_chunks: totalChunks,
    zkEnabled: true,
    fileKey: new Uint8Array(32),
  } as unknown as Awaited<ReturnType<ZKUploadService['initUpload']>>);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.includes('/zk/upload/chunk/')) {
        const i = Number((init.body as FormData).get('chunk_index'));
        chunkCalls.push(i);
        return chunkHandler(i, init);
      }
      if (url.includes('/zk/upload/complete/')) {
        completeCalls++;
        return ok({ file_id: 'zk-file', file_name: 'f', file_size: totalChunks });
      }
      throw new Error(`unexpected ${url}`);
    })
  );
}

function service() {
  const s = new ZKUploadService();
  (s as unknown as { retryDelay: number }).retryDelay = 1;
  return s;
}

// jsdom's File lacks arrayBuffer(); Node's File is spec-complete.
const file = (n: number) => new NodeFile([new Uint8Array(n)], 'f.bin') as unknown as File;

beforeEach(() => {
  chunkHandler = () => ok({ success: true });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ZK chunk upload retries and cancel', () => {
  it('encrypts and uploads every chunk, then completes', async () => {
    const svc = service();
    setup(svc, 5);
    await expect(svc.uploadFile(file(5), { concurrency: 2 })).resolves.toMatchObject({
      file_id: 'zk-file',
    });
    expect([...chunkCalls].sort()).toEqual([0, 1, 2, 3, 4]);
    expect(zk.encryptFileChunkV2).toHaveBeenCalledTimes(5);
    expect(svc.getUploadStatus('zk-up')).toBeUndefined();
  });

  it('retries a transient failure without re-encrypting the chunk', async () => {
    const svc = service();
    setup(svc, 1);
    zk.encryptFileChunkV2.mockClear();
    let n = 0;
    chunkHandler = () => (n++ < 2 ? fail(502, 'Bad Gateway') : ok());
    await expect(svc.uploadFile(file(1))).resolves.toMatchObject({ file_id: 'zk-file' });
    expect(chunkCalls).toEqual([0, 0, 0]);
    expect(zk.encryptFileChunkV2).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404, 413, 507])(
    'fails on HTTP %i at once instead of re-queueing forever',
    async (status) => {
      const svc = service();
      setup(svc, 8);
      chunkHandler = (i) => (i === 0 ? fail(status) : ok());
      await expect(svc.uploadFile(file(8), { concurrency: 2 })).rejects.toMatchObject({ status });
      expect(chunkCalls.filter((i) => i === 0)).toHaveLength(1);
      expect(chunkCalls.length).toBeLessThan(8);
      expect(completeCalls).toBe(0);
      expect(svc.getUploadStatus('zk-up')).toBeUndefined();
    }
  );

  it('gives up after bounded retries of a persistent 503', async () => {
    const svc = service();
    setup(svc, 1);
    chunkHandler = () => fail(503, 'Busy');
    await expect(svc.uploadFile(file(1))).rejects.toMatchObject({ status: 503 });
    expect(chunkCalls).toEqual([0, 0, 0, 0]);
  });

  it('cancelUpload(uploadId) actually stops the upload', async () => {
    const svc = service();
    setup(svc, 20);
    chunkHandler = (i, init) => {
      if (i === 2) svc.cancelUpload('zk-up');
      if (init.signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
      return ok();
    };
    await expect(svc.uploadFile(file(20), { concurrency: 2 })).rejects.toMatchObject({
      name: 'AbortError',
    });
    const callsAtCancel = chunkCalls.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(chunkCalls.length).toBe(callsAtCancel);
    expect(callsAtCancel).toBeLessThan(20);
    expect(completeCalls).toBe(0);
  });

  it("the caller's signal cancels the upload, including during back-off", async () => {
    const svc = service();
    (svc as unknown as { retryDelay: number }).retryDelay = 10_000;
    setup(svc, 3);
    const controller = new AbortController();
    chunkHandler = () => fail(503, 'Busy');
    const p = svc.uploadFile(file(3), { concurrency: 1, signal: controller.signal });
    await vi.waitFor(() => expect(chunkCalls).toHaveLength(1));
    controller.abort(); // mid back-off: must not wait 10s
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(chunkCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// initUpload, progress and completion
// ---------------------------------------------------------------------------

describe('ZK upload init', () => {
  const FILE_ID = '11111111-2222-4333-8444-555555555555';
  let bodies: Record<string, unknown>[];

  function initRoute(respond: (body: Record<string, unknown>) => Partial<Response>) {
    bodies = [];
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(FILE_ID);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (!url.includes('/zk/upload/init')) throw new Error(`unexpected ${url}`);
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        bodies.push(body);
        return respond(body);
      })
    );
  }

  beforeEach(() => {
    zk.prepareFileForEncryption.mockResolvedValue({
      fileKey: new Uint8Array(32),
      encryptedFileKey: 'efk',
      fileKeyIV: 'fkiv',
    });
    zk.encryptFilename.mockReturnValue({ encryptedFilename: 'ename', filenameIV: 'niv' });
    thumbs.supportsThumbnail.mockReturnValue(false);
    thumbs.generateEncryptedThumbnail.mockReset();
  });

  const okInit = (body: Record<string, unknown>) =>
    ({
      ok: true,
      json: async () => ({ upload_id: 'srv-up', file_id: (body.file_id as string).toUpperCase(), chunk_size: 2 }),
    }) as Partial<Response>;

  it('binds the encrypted key and name to a client-chosen file id', async () => {
    initRoute(okInit);
    const res = await new ZKUploadService().initUpload(file(5), 'folder-1');
    expect(zk.prepareFileForEncryption).toHaveBeenCalledWith(expect.anything(), null, FILE_ID);
    expect(zk.encryptFilename).toHaveBeenCalledWith('f.bin', FILE_ID);
    expect(bodies[0]).toMatchObject({
      file_id: FILE_ID,
      metadata_binding: 1,
      encrypted_file_name: 'ename',
      file_name_iv: 'niv',
      encrypted_file_key: 'efk',
      file_key_iv: 'fkiv',
      file_size: 5,
      parent_folder_id: 'folder-1',
      encryption_version: 2,
      encrypted_thumbnail: null,
    });
    expect(res).toMatchObject({
      upload_id: 'srv-up',
      storage_strategy: 'chunked',
      total_chunks: 3, // ceil(5 / 2)
      zkEnabled: true,
    });
  });

  it('attaches an encrypted thumbnail when supported, and tolerates its failure', async () => {
    initRoute(okInit);
    thumbs.supportsThumbnail.mockReturnValue(true);
    thumbs.generateEncryptedThumbnail.mockResolvedValueOnce({ encryptedThumbnail: 'eth', iv: 'tiv' });
    await new ZKUploadService().initUpload(file(1));
    expect(bodies[0]).toMatchObject({ encrypted_thumbnail: 'eth', thumbnail_iv: 'tiv' });

    thumbs.generateEncryptedThumbnail.mockRejectedValueOnce(new Error('canvas'));
    await new ZKUploadService().initUpload(file(1));
    expect(bodies[1]).toMatchObject({ encrypted_thumbnail: null });

    await new ZKUploadService().initUpload(file(1), null, { generateThumbnail: false });
    expect(thumbs.generateEncryptedThumbnail).toHaveBeenCalledTimes(2);
  });

  it.each([
    [() => ({ ok: false, json: async () => ({ detail: 'Quota exceeded' }) }), 'Quota exceeded'],
    [() => ({ ok: false, json: async () => ({}) }), 'Failed to initialize ZK upload'],
    [
      () => ({ ok: true, json: async () => ({ upload_id: 'u', file_id: 'someone-else', chunk_size: 1 }) }),
      'unexpected file id',
    ],
  ])('rejects a bad init response %#', async (respond, message) => {
    initRoute(respond as () => Partial<Response>);
    const onError = vi.fn();
    await expect(new ZKUploadService().uploadFile(file(1), { onError })).rejects.toThrow(message);
    expect(onError).toHaveBeenCalled();
  });

  it('a signal aborted during init stops before any chunk is sent', async () => {
    const controller = new AbortController();
    initRoute((body) => {
      controller.abort();
      return okInit(body);
    });
    await expect(
      new ZKUploadService().uploadFile(file(4), { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(bodies).toHaveLength(1);
  });
});

describe('ZK upload progress and completion', () => {
  it('reports staged progress through to 100%', async () => {
    const svc = service();
    setup(svc, 2);
    const onProgress = vi.fn();
    const onChunkComplete = vi.fn();
    await svc.uploadFile(file(2), { concurrency: 1, onProgress, onChunkComplete });
    const statuses = onProgress.mock.calls.map((c) => c[0].status as string);
    expect(statuses[0]).toMatch(/Encrypting/);
    expect(statuses).toContain('Uploading chunk 2/2...');
    expect(statuses.at(-2)).toBe('Finalizing upload...');
    expect(onProgress.mock.calls.at(-1)![0]).toMatchObject({ progress: 100, status: 'Upload complete!' });
    expect(onChunkComplete.mock.calls).toEqual([
      [0, 1, 2],
      [1, 2, 2],
    ]);
  });

  it('reports the server detail when completion fails', async () => {
    const svc = service();
    setup(svc, 1);
    const fetchFn = fetch as unknown as ReturnType<typeof vi.fn>;
    const route = fetchFn.getMockImplementation() as (url: string, init: RequestInit) => Promise<unknown>;
    fetchFn.mockImplementation(async (url: string, init: RequestInit) =>
      url.includes('/complete/')
        ? { ok: false, json: async () => ({ detail: 'missing chunk 0' }) }
        : route(url, init)
    );
    await expect(svc.uploadFile(file(1))).rejects.toThrow('missing chunk 0');
  });

  it('cancelUpload on an unknown id is a no-op', () => {
    expect(service().cancelUpload('nope')).toBe(false);
  });

  it('formats sizes and speeds', () => {
    expect(ZKUploadService.formatBytes(0)).toBe('0 B');
    expect(ZKUploadService.formatSpeed(3 * 1024)).toBe('3 KB/s');
  });
});
