import { beforeEach, describe, expect, it, vi } from 'vitest';
import SeekController, { SeekSupersededError } from '../SeekController';
import AppendQueue from '../AppendQueue';
import type { ChunkManager } from '../ChunkManager';
import type { BufferManager } from '../BufferManager';
import type { MP4ParseResult } from '../MP4Parser';
import { asSourceBuffer, FakeSourceBuffer } from '../../../test/fakeSourceBuffer';

const keyframes = [0, 2, 4, 6].map((t, i) => ({
  time: t,
  byteOffset: t * 1000,
  sampleIndex: i * 10 + 1,
  chunkIndex: Math.floor((t * 1000) / 3000),
  isKeyframe: true,
}));

function moov(seekTable = keyframes): MP4ParseResult {
  return {
    videoCodec: 'avc1.640028',
    audioCodec: null,
    codecs: 'avc1.640028',
    duration: 8,
    timescale: 1000,
    seekTable,
    moovOffset: 0,
    mdatOffset: 0,
    hasVideo: true,
    hasAudio: false,
    isFragmented: false,
  };
}

function chunkManager() {
  return {
    metadata: { file_size: 8000 },
    abort: vi.fn(),
    getChunk: vi.fn(async (i: number): Promise<Uint8Array> => new Uint8Array(i + 1)),
    getChunkIndicesForRange: vi.fn((a: number, b: number) => [a, b]),
  };
}

const make = (table = keyframes) => {
  const cm = chunkManager();
  const sc = new SeekController(
    moov(table),
    cm as unknown as ChunkManager,
    {} as BufferManager,
    3000
  );
  return { cm, sc };
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('findNearestKeyframe', () => {
  it('uses the seek table', () => {
    expect(make().sc.findNearestKeyframe(5)).toEqual({
      time: 4,
      byteOffset: 4000,
      chunkIndex: 1,
      sampleIndex: 21,
    });
  });

  it('estimates linearly without a seek table', () => {
    expect(make([]).sc.findNearestKeyframe(4)).toEqual({
      time: 4,
      byteOffset: 4000,
      chunkIndex: 1,
      sampleIndex: 0,
    });
  });
});

describe('getChunksForSeek', () => {
  it('spans from the keyframe to the end of the buffer window', () => {
    const { cm, sc } = make();
    expect(sc.getChunksForSeek(3, 4)).toEqual([2000, 6000]);
    expect(cm.getChunkIndicesForRange).toHaveBeenCalledWith(2000, 6000);
  });

  it('estimates the end without a seek table', () => {
    const { sc } = make([]);
    expect(sc.getChunksForSeek(2, 2)).toEqual([2000, 4000]);
  });
});

describe('prepareBuffer', () => {
  it('keeps the buffer when the target is already buffered', async () => {
    const sb = new FakeSourceBuffer();
    sb.ranges = [[0, 10]];
    await make().sc.prepareBuffer(asSourceBuffer(sb), 5);
    expect(sb.removed).toEqual([]);
  });

  it('waits for an update, then clears every range', async () => {
    const sb = new FakeSourceBuffer();
    sb.ranges = [
      [0, 2],
      [3, 4],
    ];
    sb.updating = true;
    const done = make().sc.prepareBuffer(asSourceBuffer(sb), 7);
    await Promise.resolve();
    expect(sb.removed).toEqual([]);
    sb.settle();
    await done;
    expect(sb.removed).toEqual([
      [0, 2],
      [3, 4],
    ]);
  });

  it('rejects on a SourceBuffer error and ignores remove() throwing', async () => {
    const sb = new FakeSourceBuffer();
    sb.ranges = [[0, 2]];
    sb.fail = 'error';
    await expect(make().sc.prepareBuffer(asSourceBuffer(sb), 7)).rejects.toThrow(
      'Failed to remove buffer'
    );

    const sb2 = new FakeSourceBuffer();
    sb2.ranges = [[0, 2]];
    vi.spyOn(sb2, 'remove').mockImplementation(() => {
      throw new Error('InvalidStateError');
    });
    await expect(make().sc.prepareBuffer(asSourceBuffer(sb2), 7)).resolves.toBeUndefined();
  });
});

describe('seek', () => {
  it('aborts in-flight work, loads the keyframe chunk and appends it', async () => {
    const { cm, sc } = make();
    const sb = new FakeSourceBuffer();
    sb.ranges = [[0, 1]];
    const q = new AppendQueue(asSourceBuffer(sb), { sliceSize: 1024 });
    const abort = vi.spyOn(q, 'abort');
    const reset = vi.spyOn(q, 'reset');

    const r = await sc.seek(6.5, asSourceBuffer(sb), q);

    expect(r).toEqual({ actualTime: 6, chunkIndex: 2, byteOffset: 6000 });
    expect(cm.abort).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalled();
    expect(reset).toHaveBeenCalled();
    expect(abort.mock.invocationCallOrder[0]).toBeLessThan(reset.mock.invocationCallOrder[0]!);
    expect(cm.getChunk).toHaveBeenCalledWith(2);
    expect(sb.removed).toEqual([[0, 1]]);
    expect(sb.appended).toEqual([3]);
    expect(sc.isSeekInProgress()).toBe(false);
    expect(sc.getStats()).toEqual({
      isSeeking: false,
      lastSeekTime: 6.5,
      seekTableSize: 4,
      duration: 8,
    });
  });

  it('aborts the previous seek when a new one starts', async () => {
    const { cm, sc } = make();
    let release!: (v: Uint8Array) => void;
    cm.getChunk.mockImplementationOnce(() => new Promise<Uint8Array>((r) => (release = r)));
    const sb = new FakeSourceBuffer();
    const q = new AppendQueue(asSourceBuffer(sb), { sliceSize: 1024 });

    const first = sc.seek(1, asSourceBuffer(sb), q);
    await vi.waitFor(() => expect(cm.getChunk).toHaveBeenCalledTimes(1));
    expect(sc.isSeekInProgress()).toBe(true);

    const second = sc.seek(5, asSourceBuffer(sb), q);
    // previous seek aborted + the new seek's own abort
    expect(cm.abort).toHaveBeenCalledTimes(3);
    await second;
    expect(sb.appended).toEqual([2]);

    // The old chunk finishes decrypting after the newer seek: it must not be
    // appended, and the old seek reports itself as superseded.
    release(new Uint8Array(7));
    await expect(first).rejects.toBeInstanceOf(SeekSupersededError);
    expect(sb.appended).toEqual([2]);
    expect(sc.isSeekInProgress()).toBe(false);
  });

  it('a superseded seek does not clear the newer seek\'s flag, whatever it failed with', async () => {
    const { cm, sc } = make();
    let fail!: (e: Error) => void;
    let release!: (v: Uint8Array) => void;
    cm.getChunk
      .mockImplementationOnce(() => new Promise<Uint8Array>((_, rej) => (fail = rej)))
      .mockImplementationOnce(() => new Promise<Uint8Array>((res) => (release = res)));
    const sb = new FakeSourceBuffer();
    const q = new AppendQueue(asSourceBuffer(sb), { sliceSize: 1024 });

    const first = sc.seek(1, asSourceBuffer(sb), q);
    await vi.waitFor(() => expect(cm.getChunk).toHaveBeenCalledTimes(1));
    const second = sc.seek(5, asSourceBuffer(sb), q);
    await vi.waitFor(() => expect(cm.getChunk).toHaveBeenCalledTimes(2));

    fail(new DOMException('The operation was aborted.', 'AbortError'));
    await expect(first).rejects.toBeInstanceOf(SeekSupersededError);
    expect(sc.isSeekInProgress()).toBe(true);

    release(new Uint8Array(1));
    await expect(second).resolves.toMatchObject({ actualTime: 4 });
    expect(sc.isSeekInProgress()).toBe(false);
  });

  it('cancel() supersedes an in-flight seek', async () => {
    const { cm, sc } = make();
    let release!: (v: Uint8Array) => void;
    cm.getChunk.mockImplementationOnce(() => new Promise<Uint8Array>((r) => (release = r)));
    const sb = new FakeSourceBuffer();
    const q = new AppendQueue(asSourceBuffer(sb), { sliceSize: 1024 });
    const pending = sc.seek(1, asSourceBuffer(sb), q);
    await vi.waitFor(() => expect(cm.getChunk).toHaveBeenCalled());
    sc.cancel();
    release(new Uint8Array(1));
    await expect(pending).rejects.toBeInstanceOf(SeekSupersededError);
    expect(sb.appended).toEqual([]);
  });

  it('a seek replaced while clearing the buffer stops before appending', async () => {
    const { cm, sc } = make();
    const sb = new FakeSourceBuffer();
    sb.updating = true; // first seek waits in prepareBuffer
    const q = new AppendQueue(asSourceBuffer(sb), { sliceSize: 1024 });
    const first = sc.seek(1, asSourceBuffer(sb), q);
    sc.cancel();
    sb.settle();
    await expect(first).rejects.toBeInstanceOf(SeekSupersededError);
    expect(cm.getChunk).not.toHaveBeenCalled();
  });

  it('clears the seeking flag when loading fails', async () => {
    const { cm, sc } = make();
    cm.getChunk.mockRejectedValueOnce(new Error('network'));
    const sb = new FakeSourceBuffer();
    const q = new AppendQueue(asSourceBuffer(sb));
    await expect(sc.seek(1, asSourceBuffer(sb), q)).rejects.toThrow('network');
    expect(sc.isSeekInProgress()).toBe(false);
  });

  it('cancel stops the chunk manager', () => {
    const { cm, sc } = make();
    sc.cancel();
    expect(cm.abort).toHaveBeenCalled();
    expect(sc.isSeekInProgress()).toBe(false);
  });
});
