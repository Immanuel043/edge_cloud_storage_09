import { afterEach, describe, expect, it, vi } from 'vitest';
import AppendQueue, { getRecommendedSliceSize, isIOSSafari, isSafari } from '../AppendQueue';

/** Minimal SourceBuffer: appendBuffer flips `updating` and fires updateend async. */
class FakeSourceBuffer extends EventTarget {
  updating = false;
  appended: number[] = [];
  failNext: Error | null = null;
  fireError = false;
  abort = vi.fn();

  appendBuffer(data: ArrayBuffer): void {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    this.appended.push(data.byteLength);
    this.updating = true;
    setTimeout(() => {
      this.updating = false;
      this.dispatchEvent(new Event(this.fireError ? 'error' : 'updateend'));
    }, 0);
  }
}

const asSB = (b: FakeSourceBuffer) => b as unknown as SourceBuffer;

function setUA(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
}

describe('browser detection', () => {
  const original = navigator.userAgent;
  afterEach(() => setUA(original));

  it('detects Chrome as not Safari, 2MB slices', () => {
    setUA('Mozilla/5.0 (X11) AppleWebKit Chrome/120 Safari/537.36');
    expect(isSafari()).toBe(false);
    expect(isIOSSafari()).toBe(false);
    expect(getRecommendedSliceSize()).toBe(2 * 1024 * 1024);
  });

  it('detects macOS Safari, 1MB slices', () => {
    setUA('Mozilla/5.0 (Macintosh) AppleWebKit Version/17 Safari/605.1.15');
    expect(isSafari()).toBe(true);
    expect(getRecommendedSliceSize()).toBe(1024 * 1024);
  });

  it('detects iOS Safari, 512KB slices', () => {
    setUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17 Mobile Safari/604.1');
    expect(isIOSSafari()).toBe(true);
    expect(getRecommendedSliceSize()).toBe(512 * 1024);
  });
});

describe('AppendQueue', () => {
  it('slices large buffers and appends segments in order', async () => {
    const sb = new FakeSourceBuffer();
    const q = new AppendQueue(asSB(sb), { sliceSize: 4 });
    await q.append(new Uint8Array(10));
    expect(sb.appended).toEqual([4, 4, 2]);
    expect(q.getStats()).toEqual({ queueLength: 0, isProcessing: false, aborted: false, sliceSize: 4 });
  });

  it('appends small buffers whole and serialises concurrent appends', async () => {
    const sb = new FakeSourceBuffer();
    const q = new AppendQueue(asSB(sb), { sliceSize: 100 });
    await Promise.all([q.append(new ArrayBuffer(3)), q.append(new ArrayBuffer(5))]);
    expect(sb.appended).toEqual([3, 5]);
  });

  it('waits for an in-progress update before appending', async () => {
    const sb = new FakeSourceBuffer();
    sb.updating = true;
    const q = new AppendQueue(asSB(sb), { sliceSize: 100 });
    const done = q.append(new ArrayBuffer(2));
    expect(sb.appended).toEqual([]);
    sb.updating = false;
    sb.dispatchEvent(new Event('updateend'));
    await done;
    expect(sb.appended).toEqual([2]);
  });

  it('rejects when the SourceBuffer reports an error', async () => {
    const sb = new FakeSourceBuffer();
    sb.fireError = true;
    const q = new AppendQueue(asSB(sb), { sliceSize: 100 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(q.append(new ArrayBuffer(1))).rejects.toThrow('SourceBuffer error');
  });

  it('re-queues on QuotaExceededError and rejects', async () => {
    const sb = new FakeSourceBuffer();
    const err = new Error('full');
    err.name = 'QuotaExceededError';
    sb.failNext = err;
    const q = new AppendQueue(asSB(sb), { sliceSize: 100 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(q.append(new ArrayBuffer(1))).rejects.toBe(err);
    expect(q.getStats().queueLength).toBe(1);
    q.clear();
    expect(q.getStats().queueLength).toBe(0);
  });

  it('wraps non-Error throws', async () => {
    const sb = new FakeSourceBuffer();
    vi.spyOn(sb, 'appendBuffer').mockImplementation(() => {
      throw 'boom';
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const q = new AppendQueue(asSB(sb), { sliceSize: 100 });
    await expect(q.append(new ArrayBuffer(1))).rejects.toThrow('boom');
  });

  it('abort rejects pending work, aborts the buffer and blocks new appends', async () => {
    const sb = new FakeSourceBuffer();
    sb.updating = true;
    const q = new AppendQueue(asSB(sb), { sliceSize: 100 });
    const pending = q.append(new ArrayBuffer(1));
    q.abort();
    await expect(pending).rejects.toThrow('aborted');
    expect(sb.abort).toHaveBeenCalled();
    await expect(q.append(new ArrayBuffer(1))).rejects.toThrow('has been aborted');

    q.reset();
    sb.updating = false;
    await q.append(new ArrayBuffer(4));
    expect(sb.appended).toEqual([4]);
  });

  it('abort ignores errors from SourceBuffer.abort', () => {
    const sb = new FakeSourceBuffer();
    sb.updating = true;
    sb.abort.mockImplementation(() => {
      throw new Error('InvalidStateError');
    });
    const q = new AppendQueue(asSB(sb));
    expect(() => q.abort()).not.toThrow();
  });
});
