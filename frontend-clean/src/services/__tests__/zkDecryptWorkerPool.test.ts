import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeWorker } from '../../test/fakeWorker';

const zk = vi.hoisted(() => ({ decryptFileChunk: vi.fn() }));
vi.mock('../zkEncryptionService', () => zk);

import ZKDecryptWorkerPool, { getWorkerPool, terminateWorkerPool } from '../zkDecryptWorkerPool';

const flush = () => new Promise((r) => setTimeout(r, 0));

async function readyPool(size = 2) {
  const pool = new ZKDecryptWorkerPool(size);
  const init = pool.init();
  FakeWorker.instances.forEach((w) => w.reply({ type: 'WORKER_READY' }));
  await init;
  return pool;
}

beforeEach(() => {
  FakeWorker.instances = [];
  vi.stubGlobal('Worker', FakeWorker);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  zk.decryptFileChunk.mockReset();
});

afterEach(() => {
  terminateWorkerPool();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ZKDecryptWorkerPool', () => {
  it('initialises the requested number of workers and is idempotent', async () => {
    const pool = await readyPool(3);
    expect(FakeWorker.instances).toHaveLength(3);
    expect(pool.getStats()).toEqual({ poolSize: 3, availableWorkers: 3, queuedJobs: 0, activeJobs: 0 });
    await pool.init();
    expect(FakeWorker.instances).toHaveLength(3);
  });

  it('rejects init when a worker errors before becoming ready', async () => {
    const pool = new ZKDecryptWorkerPool(1);
    const init = pool.init();
    FakeWorker.instances[0]!.fail('boom');
    await expect(init).rejects.toBeDefined();
  });

  it('decrypts V2 chunks on the main thread with the file id', async () => {
    zk.decryptFileChunk.mockReturnValue(new Uint8Array([9]));
    const pool = new ZKDecryptWorkerPool(1);
    const key = new Uint8Array([1]);
    const res = await pool.decryptChunk(new Uint8Array([0x02, 5]), key, 4, 'f1');
    expect(res).toEqual({ chunkIndex: 4, decryptedChunk: new Uint8Array([9]) });
    expect(zk.decryptFileChunk).toHaveBeenCalledWith(expect.any(Uint8Array), key, 'f1', 4);
    expect(FakeWorker.instances).toHaveLength(0);

    zk.decryptFileChunk.mockImplementation(() => {
      throw new Error('tag mismatch');
    });
    await expect(pool.decryptChunk(new Uint8Array([0x02]), key, 7)).rejects.toThrow(
      'V2 chunk 7 decryption failed: tag mismatch'
    );
  });

  it('sends V1 chunks to a worker and resolves with its result', async () => {
    const pool = await readyPool(1);
    const p = pool.decryptChunk(new Uint8Array([1, 2, 3]), new Uint8Array([7]), 0);
    const w = FakeWorker.instances[0]!;
    const { msg, transfer } = w.last!;
    expect(msg.type).toBe('DECRYPT_CHUNK');
    expect(msg.data).toMatchObject({ chunkIndex: 0, jobId: 0 });
    expect(Array.from(new Uint8Array(msg.data.encryptedChunk))).toEqual([1, 2, 3]);
    expect(transfer).toEqual([msg.data.encryptedChunk, msg.data.fileKey]);

    w.reply({ type: 'DECRYPT_SUCCESS', data: { jobId: 0, chunkIndex: 0, decryptedChunk: new Uint8Array([4]).buffer } });
    const res = await p;
    expect(Array.from(res.decryptedChunk)).toEqual([4]);
    expect(pool.getStats()).toMatchObject({ availableWorkers: 1, activeJobs: 0 });
  });

  it('does not detach the caller key or send bytes outside a view', async () => {
    const pool = await readyPool(1);
    const key = new Uint8Array([1, 2, 3, 4]);
    const backing = new Uint8Array([0, 0, 5, 6, 0]);
    void pool.decryptChunk(backing.subarray(2, 4), key, 0);
    void pool.decryptChunk(new Uint8Array([8]), key, 1);

    // The caller's key is still usable for the second (queued) chunk.
    expect(key.byteLength).toBe(4);
    const first = FakeWorker.instances[0]!.last!.msg;
    expect(Array.from(new Uint8Array(first.data.encryptedChunk))).toEqual([5, 6]);
    expect(Array.from(new Uint8Array(first.data.fileKey))).toEqual([1, 2, 3, 4]);
  });

  it('queues jobs when busy and dispatches them as workers free up', async () => {
    const pool = await readyPool(1);
    const w = FakeWorker.instances[0]!;
    const a = pool.decryptChunk(new Uint8Array([1]), new Uint8Array([1]), 0);
    const b = pool.decryptChunk(new Uint8Array([3]), new Uint8Array([1]), 1);
    expect(pool.getStats()).toMatchObject({ queuedJobs: 1, activeJobs: 2, availableWorkers: 0 });

    w.reply({ type: 'DECRYPT_SUCCESS', data: { jobId: 0, chunkIndex: 0, decryptedChunk: new ArrayBuffer(1) } });
    await a;
    expect(w.last!.msg.data).toMatchObject({ jobId: 1, chunkIndex: 1 });
    w.reply({ type: 'DECRYPT_SUCCESS', data: { jobId: 1, chunkIndex: 1, decryptedChunk: new ArrayBuffer(2) } });
    expect((await b).decryptedChunk.byteLength).toBe(2);
  });

  it('rejects the first job (id 0) when its worker reports an error', async () => {
    const pool = await readyPool(1);
    const p = pool.decryptChunk(new Uint8Array([1]), new Uint8Array([1]), 0);
    FakeWorker.instances[0]!.reply({ type: 'DECRYPT_ERROR', data: { jobId: 0, chunkIndex: 0, error: 'bad tag' } });
    await expect(p).rejects.toThrow('Chunk 0 decryption failed: bad tag');
    expect(pool.getStats()).toMatchObject({ availableWorkers: 1, activeJobs: 0 });
  });

  // Note: a first byte of 0x02 marks a V2 chunk, so V1 test data avoids it.
  it('decrypts many chunks in parallel', async () => {
    const pool = await readyPool(2);
    const key = new Uint8Array([1]);
    const p = pool.decryptChunksParallel([0, 1, 2].map((i) => ({ encryptedChunk: new Uint8Array([0x10 + i]), fileKey: key, chunkIndex: i })));
    await flush();
    for (let jobId = 0; jobId < 3; jobId++) {
      const w = FakeWorker.instances.find((x) => x.posted.some((m: any) => m.msg.data.jobId === jobId))!;
      w.reply({ type: 'DECRYPT_SUCCESS', data: { jobId, chunkIndex: jobId, decryptedChunk: new Uint8Array([jobId * 10]).buffer } });
    }
    const res = await p;
    expect(res.map((r) => [r.chunkIndex, r.decryptedChunk[0]])).toEqual([[0, 0], [1, 10], [2, 20]]);
  });

  it('terminate stops workers and rejects pending jobs', async () => {
    const pool = await readyPool(1);
    const p = pool.decryptChunk(new Uint8Array([1]), new Uint8Array([1]), 0);
    pool.terminate();
    await expect(p).rejects.toThrow('terminated');
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    expect(pool.getStats()).toMatchObject({ availableWorkers: 0, activeJobs: 0 });
  });

  it('getWorkerPool is a singleton until terminated', () => {
    const a = getWorkerPool();
    expect(getWorkerPool()).toBe(a);
    terminateWorkerPool();
    expect(getWorkerPool()).not.toBe(a);
  });
});
