import { readFileSync } from 'fs';
import { resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSourceBuffer } from '../../../test/fakeSourceBuffer';

// ---- Fake ChunkManager: serves a byte array split into `fake.chunkSize` chunks.
const fake = vi.hoisted(() => ({
  data: new Uint8Array(0) as Uint8Array,
  chunkSize: 8192,
  failChunk: -1,
  instances: [] as any[],
}));

vi.mock('../ChunkManager', () => ({
  ChunkManager: class {
    totalChunks: number;
    fileKey: Uint8Array | null = new Uint8Array(32);
    isDestroyed = false;
    getChunk = vi.fn(async (i: number) => {
      if (i === fake.failChunk) throw new Error(`chunk ${i} unavailable`);
      return fake.data.slice(i * fake.chunkSize, (i + 1) * fake.chunkSize);
    });
    getChunks = vi.fn(async (start: number, count: number) =>
      fake.data.slice(start * fake.chunkSize, (start + count) * fake.chunkSize)
    );
    init = vi.fn(async () => {});
    prefetch = vi.fn(async () => {});
    abort = vi.fn();
    clear = vi.fn();
    destroy = vi.fn();
    _ensureFileKey = vi.fn();
    getStats = vi.fn(() => ({ cached: 0 }));
    constructor(
      public fileId: string,
      public metadata: { file_size: number }
    ) {
      this.totalChunks = Math.ceil(metadata.file_size / fake.chunkSize);
      fake.instances.push(this);
    }
  },
}));

import { MediaErrorCodes, SecureMediaController } from '../SecureMediaController';

// ---- Fake MediaSource: opens asynchronously once its object URL is created.
class FakeMediaSource extends EventTarget {
  static supported = true;
  static isTypeSupported = vi.fn((_type: string) => FakeMediaSource.supported);
  readyState: 'closed' | 'open' | 'ended' = 'closed';
  sourceBuffers: FakeSourceBuffer[] = [];
  addSourceBuffer = vi.fn(() => {
    const sb = new FakeSourceBuffer();
    this.sourceBuffers.push(sb);
    return sb;
  });
  endOfStream = vi.fn(() => {
    this.readyState = 'ended';
  });
}

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(resolve(__dirname, '../../../test/fixtures', name)));

/** keyframes-3s.mp4 with its moov moved to the end of the file. */
function moovAtEnd(): Uint8Array {
  const b = fixture('keyframes-3s.mp4');
  const boxes: Uint8Array[] = [];
  for (let o = 0; o < b.length; ) {
    const n = new DataView(b.buffer, b.byteOffset + o).getUint32(0);
    boxes.push(b.subarray(o, o + n));
    o += n;
  }
  const order = [0, 2, 3, 1]; // ftyp, free, mdat, moov
  const out = new Uint8Array(b.length);
  let off = 0;
  for (const i of order) {
    out.set(boxes[i]!, off);
    off += boxes[i]!.length;
  }
  return out;
}

let video: HTMLVideoElement;
let mediaSources: FakeMediaSource[];
let revoked: string[];
let urlCount: number;
let blobVideoFails: boolean;

function makeVideo(): HTMLVideoElement {
  const v = document.createElement('video');
  let src = '';
  Object.defineProperty(v, 'src', {
    get: () => src,
    set: (value: string) => {
      src = value;
      if (value.startsWith('blob:file')) {
        setTimeout(() =>
          v.dispatchEvent(new Event(blobVideoFails ? 'error' : 'loadedmetadata'))
        );
      }
    },
  });
  let time = 0;
  Object.defineProperty(v, 'currentTime', { get: () => time, set: (t: number) => (time = t) });
  return v;
}

const meta = (size: number) => ({ file_size: size, encrypted_file_key: 'k', file_key_iv: 'iv' }) as any;
const flush = () => new Promise((r) => setTimeout(r, 0));

async function start(data: Uint8Array, opts: Record<string, unknown> = {}) {
  fake.data = data;
  const c = new SecureMediaController();
  (c as any).chunkSize = fake.chunkSize;
  const handlers = {
    onError: vi.fn(),
    onReady: vi.fn(),
    onBuffering: vi.fn(),
    onProgress: vi.fn(),
    ...opts,
  };
  const ok = await c.init('file-1', video, meta(data.length), handlers);
  return { c, ok, ...handlers };
}

beforeEach(() => {
  fake.chunkSize = 8192;
  fake.failChunk = -1;
  fake.instances = [];
  mediaSources = [];
  revoked = [];
  urlCount = 0;
  blobVideoFails = false;
  FakeMediaSource.supported = true;
  SecureMediaController.HEADER_SIZE = 5 * 1024 * 1024;

  vi.stubGlobal(
    'MediaSource',
    class extends FakeMediaSource {
      constructor() {
        super();
        mediaSources.push(this);
      }
    }
  );
  (window as any).MediaSource = globalThis.MediaSource;
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn((obj: unknown) => {
      const url = obj instanceof FakeMediaSource ? `blob:ms-${++urlCount}` : `blob:file-${++urlCount}`;
      if (obj instanceof FakeMediaSource) {
        setTimeout(() => {
          obj.readyState = 'open';
          obj.dispatchEvent(new Event('sourceopen'));
        });
      }
      return url;
    }),
    revokeObjectURL: vi.fn((u: string) => revoked.push(u)),
  });

  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  video = makeVideo();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as any).MediaSource;
  vi.restoreAllMocks();
});

describe('SecureMediaController init', () => {
  it('reports MSE_NOT_SUPPORTED without MediaSource', async () => {
    vi.stubGlobal('MediaSource', undefined);
    delete (window as any).MediaSource;
    const onError = vi.fn();
    const c = new SecureMediaController();
    expect(await c.init('f', video, meta(1), { onError })).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: MediaErrorCodes.MSE_NOT_SUPPORTED }));
  });

  it('reports CODEC_NOT_SUPPORTED when MP4 is unsupported', async () => {
    FakeMediaSource.supported = false;
    const { ok, onError } = await start(fixture('fragmented.mp4'));
    expect(ok).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: MediaErrorCodes.CODEC_NOT_SUPPORTED }));
  });

  it('rejects data that is not an MP4 (e.g. wrong key)', async () => {
    const { ok, onError, onReady } = await start(new Uint8Array(64).fill(0xab));
    expect(ok).toBe(false);
    expect(onReady).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith({
      code: MediaErrorCodes.FETCH_FAILED,
      message: expect.stringContaining('not valid MP4'),
    });
  });

  it('refuses to init a destroyed controller', async () => {
    const c = new SecureMediaController();
    await c.destroy();
    await expect(c.init('f', video, meta(1))).rejects.toThrow('destroyed');
  });
});

describe('SecureMediaController blob playback (non-fragmented MP4)', () => {
  it('downloads every chunk, plays from a blob URL and reports progress', async () => {
    const data = fixture('keyframes-3s.mp4');
    const { c, ok, onReady, onProgress, onBuffering } = await start(data);
    expect(ok).toBe(true);
    expect(onReady).toHaveBeenCalledOnce();
    expect(video.src).toMatch(/^blob:file-/);
    expect(onBuffering.mock.calls).toEqual([[true], [false]]);
    const total = Math.ceil(data.length / fake.chunkSize);
    expect(onProgress).toHaveBeenCalledTimes(total);
    expect(onProgress.mock.calls.at(-1)![0]).toMatchObject({ downloadProgress: 100, duration: 3 });
    expect(c.getStats()).toMatchObject({
      fileId: 'file-1',
      isReady: true,
      useBlobFallback: true,
      isFragmented: false,
      duration: 3,
      totalChunks: total,
    });

    // Seeking and waiting are no-ops; timeupdate reports the whole file as buffered.
    onProgress.mockClear();
    video.dispatchEvent(new Event('seeking'));
    video.dispatchEvent(new Event('waiting'));
    video.dispatchEvent(new Event('timeupdate'));
    await flush();
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ buffered: 100 }));
    expect(onBuffering).toHaveBeenCalledTimes(2);
  });

  it('uses the full download when the moov box is past the header', async () => {
    SecureMediaController.HEADER_SIZE = fake.chunkSize;
    const { ok, onProgress, c } = await start(moovAtEnd());
    expect(ok).toBe(true);
    // Whole file was fetched once for the moov search and reused for the blob.
    const cm = fake.instances[0];
    expect(cm.getChunks).toHaveBeenLastCalledWith(0, cm.totalChunks);
    expect(cm.getChunk).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
    expect(c.getStats().codecs).toContain('avc1');
  });

  it('fails clearly when the key is lost before the full moov search', async () => {
    SecureMediaController.HEADER_SIZE = fake.chunkSize;
    fake.data = moovAtEnd();
    const c = new SecureMediaController();
    (c as any).chunkSize = fake.chunkSize;
    const onError = vi.fn();
    const p = c.init('f', video, meta(fake.data.length), { onError });
    const cm = fake.instances[0];
    cm.fileKey = null;
    cm._ensureFileKey.mockImplementation(() => {
      throw new Error('session locked');
    });
    expect(await p).toBe(false);
    expect(onError.mock.calls[0]![0].message).toMatch(/File key lost.*session locked/);
  });

  it('reports a chunk download failure', async () => {
    fake.failChunk = 1;
    const { ok, onError } = await start(fixture('keyframes-3s.mp4'));
    expect(ok).toBe(false);
    expect(onError.mock.calls[0]![0].message).toBe('Failed to download chunk 1: chunk 1 unavailable');
  });

  it('reports a video element load error', async () => {
    blobVideoFails = true;
    const { ok, onError } = await start(fixture('keyframes-3s.mp4'));
    expect(ok).toBe(false);
    expect(onError.mock.calls[0]![0].message).toMatch(/^Failed to load video/);
  });
});

describe('SecureMediaController MSE playback (fragmented MP4)', () => {
  it('opens a MediaSource with the parsed codecs and buffers initial chunks', async () => {
    const data = fixture('fragmented.mp4');
    const { c, ok, onReady, onError } = await start(data);
    expect(onError).not.toHaveBeenCalled();
    expect(ok).toBe(true);
    expect(onReady).toHaveBeenCalledOnce();
    const ms = mediaSources[0]!;
    expect(video.src).toBe('blob:ms-1');
    expect(ms.addSourceBuffer).toHaveBeenCalledWith(expect.stringMatching(/^video\/mp4; codecs="avc1/));
    // Header chunk + two more (3 initial chunks on desktop).
    const appended = ms.sourceBuffers[0]!.appended;
    expect(appended.length).toBeGreaterThanOrEqual(2);
    expect(c.getStats()).toMatchObject({ isFragmented: true, useBlobFallback: false, currentChunk: 2 });
  });

  it('fails when the browser cannot play the parsed codecs', async () => {
    FakeMediaSource.isTypeSupported.mockImplementation((t: string) => !t.includes('codecs="avc1'));
    const { ok, onError } = await start(fixture('fragmented.mp4'));
    expect(ok).toBe(false);
    expect(onError.mock.calls[0]![0].message).toMatch(/^Codec not supported/);
    FakeMediaSource.isTypeSupported.mockImplementation(() => FakeMediaSource.supported);
  });

  it('seeks through the SeekController and tracks the chunk index', async () => {
    const { c, onBuffering, onError } = await start(fixture('fragmented.mp4'));
    const seek = vi
      .spyOn((c as any).seekController, 'seek')
      .mockResolvedValueOnce({ chunkIndex: 1 })
      .mockRejectedValueOnce(new Error('no keyframe'));
    onBuffering.mockClear();

    video.currentTime = 1;
    video.dispatchEvent(new Event('seeking'));
    await flush();
    expect(seek).toHaveBeenCalledWith(1, expect.anything(), expect.anything());
    expect(c.getStats().currentChunk).toBe(2);
    expect(onBuffering.mock.calls).toEqual([[true], [false]]);

    video.dispatchEvent(new Event('seeking'));
    await flush();
    expect(onError).toHaveBeenCalledWith({ code: MediaErrorCodes.SEEK_FAILED, message: 'no keyframe' });
    expect(onBuffering).toHaveBeenLastCalledWith(false);
  });

  it('ends the stream when waiting past the last chunk', async () => {
    const { onBuffering } = await start(fixture('fragmented.mp4'));
    video.dispatchEvent(new Event('waiting'));
    await flush();
    expect(onBuffering).toHaveBeenLastCalledWith(true);
    expect(mediaSources[0]!.endOfStream).toHaveBeenCalled();
  });

  it('fetches the next chunk on timeupdate when the buffer runs low', async () => {
    const big = new Uint8Array(fake.chunkSize * 6);
    big.set(fixture('fragmented.mp4'));
    const { c, onProgress } = await start(big);
    const cm = fake.instances[0];
    const bm = (c as any).bufferManager;
    vi.spyOn(bm, 'getBufferHealth').mockReturnValue({
      bufferedAhead: 1,
      bufferedBehind: 100,
      needsMore: true,
      ranges: [{ start: 0, end: 1 }],
    });
    vi.spyOn(bm, 'getBufferedEnd').mockReturnValue(0);
    const cleanup = vi.spyOn(bm, 'cleanup').mockResolvedValue(undefined);

    video.dispatchEvent(new Event('timeupdate'));
    await vi.waitFor(() => expect(cm.prefetch).toHaveBeenCalledWith([4, 5]));
    expect(cm.getChunk).toHaveBeenLastCalledWith(3);
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ buffered: 1, bufferedRanges: [[0, 1]] }));
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
    expect(c.getStats().currentChunk).toBe(4);
  });

  it('reports fetch errors from background buffering', async () => {
    const big = new Uint8Array(fake.chunkSize * 6);
    big.set(fixture('fragmented.mp4'));
    const { onError } = await start(big);
    fake.failChunk = 3;
    video.dispatchEvent(new Event('waiting'));
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith({ code: MediaErrorCodes.FETCH_FAILED, message: 'chunk 3 unavailable' })
    );
  });

  it('surfaces media decode errors from the element', async () => {
    const { onError } = await start(fixture('fragmented.mp4'));
    Object.defineProperty(video, 'error', { value: { message: 'decode' }, configurable: true });
    video.dispatchEvent(new Event('error'));
    expect(onError).toHaveBeenCalledWith({ code: MediaErrorCodes.MEDIA_DECODE_ERROR, message: 'decode' });
  });
});

describe('SecureMediaController controls and teardown', () => {
  it('play/pause/seek drive the element; play is refused while locked', async () => {
    const { c, onError } = await start(fixture('fragmented.mp4'));
    await c.play();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    c.pause();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    c.seek(2);
    expect(video.currentTime).toBe(2);

    c.lock();
    await c.play();
    expect(onError).toHaveBeenLastCalledWith({ code: MediaErrorCodes.SESSION_LOCKED, message: 'Session is locked' });
  });

  it('lock aborts work, clears the element and revokes the MediaSource URL', async () => {
    const { c } = await start(fixture('fragmented.mp4'));
    const cm = fake.instances[0];
    c.lock();
    c.lock(); // idempotent
    expect(cm.abort).toHaveBeenCalled();
    expect(cm.clear).toHaveBeenCalledOnce();
    expect(mediaSources[0]!.endOfStream).toHaveBeenCalled();
    expect(video.src).toBe('');
    expect(revoked).toEqual(['blob:ms-1']);
    expect(c.getStats()).toMatchObject({ isLocked: true, codecs: '', duration: 0 });
  });

  it('lock revokes the blob URL in fallback mode', async () => {
    const { c } = await start(fixture('keyframes-3s.mp4'));
    const url = video.src;
    c.lock();
    expect(revoked).toEqual([url]);
  });

  it('destroy detaches listeners, destroys the chunk manager and is idempotent', async () => {
    const { c, onError } = await start(fixture('fragmented.mp4'));
    const cm = fake.instances[0];
    const v = video;
    await c.destroy();
    await c.destroy();
    expect(cm.destroy).toHaveBeenCalledOnce();
    v.dispatchEvent(new Event('error'));
    expect(onError).not.toHaveBeenCalled();
    expect(c.getStats()).toMatchObject({ isDestroyed: true, totalChunks: 0, buffer: null, chunks: null });
  });

  it('a destroy during init stops quietly without errors', async () => {
    fake.data = fixture('fragmented.mp4');
    const c = new SecureMediaController();
    (c as any).chunkSize = fake.chunkSize;
    const onError = vi.fn();
    const onReady = vi.fn();
    const p = c.init('f', video, meta(fake.data.length), { onError, onReady });
    await c.destroy();
    expect(await p).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
  });

  it('registers callbacks via the on* setters', async () => {
    const c = new SecureMediaController();
    const cbs = { p: vi.fn(), e: vi.fn(), r: vi.fn(), b: vi.fn() };
    c.onProgress(cbs.p);
    c.onError(cbs.e);
    c.onReady(cbs.r);
    c.onBuffering(cbs.b);
    fake.data = fixture('keyframes-3s.mp4');
    (c as any).chunkSize = fake.chunkSize;
    expect(await c.init('f', video, meta(fake.data.length))).toBe(true);
    expect(cbs.r).toHaveBeenCalled();
    expect(cbs.b).toHaveBeenCalled();
    expect(cbs.p).toHaveBeenCalled();
  });
});
