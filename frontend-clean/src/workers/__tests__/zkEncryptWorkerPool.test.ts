import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeWorker } from '../../test/fakeWorker';
import { ZKEncryptWorkerPool, getEncryptWorkerPool, terminateEncryptWorkerPool } from '../zkEncryptWorkerPool';

beforeEach(() => {
  FakeWorker.instances = [];
  vi.stubGlobal('Worker', FakeWorker);
  vi.spyOn(navigator, 'hardwareConcurrency', 'get').mockReturnValue(2);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  terminateEncryptWorkerPool();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const idOf = (w: FakeWorker) => w.last!.msg.id as string;

describe('ZKEncryptWorkerPool', () => {
  it('sizes the pool from hardwareConcurrency', () => {
    const pool = new ZKEncryptWorkerPool();
    expect(FakeWorker.instances).toHaveLength(2);
    expect(pool.getStats()).toEqual({ poolSize: 2, busyWorkers: 0, queuedTasks: 0, availableWorkers: 2 });
  });

  it('posts an encrypt task and resolves with the worker result', async () => {
    const pool = new ZKEncryptWorkerPool();
    const p = pool.encryptChunk(new Uint8Array([1, 2]), new Uint8Array([9]), 'f1', 3);
    const w = FakeWorker.instances[0]!;
    expect(w.last!.msg).toMatchObject({
      type: 'encrypt',
      payload: { chunkData: [1, 2], fileKey: [9], fileId: 'f1', chunkIndex: 3 },
    });
    // Messages for other ids (e.g. the 'ready' signal) are ignored.
    w.reply({ type: 'ready' });
    w.reply({ id: 'other', result: new Uint8Array([0]).buffer });
    w.reply({ id: idOf(w), result: new Uint8Array([7, 7]).buffer });
    expect(Array.from(await p)).toEqual([7, 7]);
    expect(pool.getStats().busyWorkers).toBe(0);
  });

  it('rejects on a worker-reported error and on a worker crash', async () => {
    const pool = new ZKEncryptWorkerPool();
    const a = pool.encryptChunk(new Uint8Array([1]), new Uint8Array([1]), 'f', 0);
    const b = pool.encryptChunk(new Uint8Array([2]), new Uint8Array([1]), 'f', 1);
    const [w0, w1] = FakeWorker.instances as [FakeWorker, FakeWorker];
    w0.reply({ id: idOf(w0), error: 'bad key' });
    await expect(a).rejects.toThrow('bad key');
    w1.fail('crashed');
    await expect(b).rejects.toThrow('Worker 1 error: crashed');
    expect(pool.getStats().busyWorkers).toBe(0);
  });

  it('queues tasks beyond the pool size and drains the queue in order', async () => {
    const pool = new ZKEncryptWorkerPool();
    const ps = [0, 1, 2].map((i) => pool.encryptChunk(new Uint8Array([i]), new Uint8Array([1]), 'f', i));
    expect(pool.getStats()).toMatchObject({ busyWorkers: 2, queuedTasks: 1 });
    const w0 = FakeWorker.instances[0]!;
    w0.reply({ id: idOf(w0), result: new Uint8Array([10]).buffer });
    expect(w0.last!.msg.payload.chunkIndex).toBe(2);
    w0.reply({ id: idOf(w0), result: new Uint8Array([12]).buffer });
    const w1 = FakeWorker.instances[1]!;
    w1.reply({ id: idOf(w1), result: new Uint8Array([11]).buffer });
    expect((await Promise.all(ps)).map((r) => r[0])).toEqual([10, 11, 12]);
  });

  it('terminate stops workers and rejects running and queued tasks', async () => {
    const pool = new ZKEncryptWorkerPool();
    const ps = [0, 1, 2].map((i) => pool.encryptChunk(new Uint8Array([i]), new Uint8Array([1]), 'f', i));
    pool.terminate();
    for (const p of ps) await expect(p).rejects.toThrow('terminated');
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
    expect(pool.getStats()).toMatchObject({ busyWorkers: 0, queuedTasks: 0 });
  });

  it('getEncryptWorkerPool is a singleton until terminated', () => {
    const a = getEncryptWorkerPool();
    expect(getEncryptWorkerPool()).toBe(a);
    terminateEncryptWorkerPool();
    expect(getEncryptWorkerPool()).not.toBe(a);
  });
});
