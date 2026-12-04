import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BufferManager from '../BufferManager';
import { asSourceBuffer, FakeSourceBuffer } from '../../../test/fakeSourceBuffer';

const setUA = (ua: string) =>
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
const originalUA = navigator.userAgent;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => setUA(originalUA));

function make(ranges: [number, number][], opts = {}) {
  const sb = new FakeSourceBuffer();
  sb.ranges = ranges;
  return { sb, bm: new BufferManager(asSourceBuffer(sb), opts) };
}

describe('BufferManager config', () => {
  it.each([
    ['Mozilla/5.0 (X11) Chrome/120 Safari/537.36', 30, 30],
    ['Mozilla/5.0 (Macintosh) Version/17 Safari/605.1.15', 30, 20],
    ['Mozilla/5.0 (iPhone) Version/17 Mobile Safari/604.1', 15, 10],
  ])('%s', (ua, ahead, behind) => {
    setUA(ua);
    const s = make([]).bm.getStats();
    expect([s.bufferAhead, s.bufferBehind]).toEqual([ahead, behind]);
  });

  it('options override the browser defaults', () => {
    const s = make([], { bufferAhead: 5, bufferBehind: 6 }).bm.getStats();
    expect([s.bufferAhead, s.bufferBehind]).toEqual([5, 6]);
  });
});

describe('getBufferHealth', () => {
  it('measures the range around the playhead', () => {
    const { bm } = make(
      [
        [0, 10],
        [20, 50],
        [60, 70],
      ],
      { minBuffer: 10 }
    );
    expect(bm.getBufferHealth(25)).toEqual({
      bufferedAhead: 25,
      bufferedBehind: 5,
      totalBuffered: 50,
      needsMore: false,
      ranges: [
        { start: 0, end: 10 },
        { start: 20, end: 50 },
        { start: 60, end: 70 },
      ],
    });
    expect(bm.needsMoreData(45)).toBe(true);
  });

  it('needs more when the playhead is in a gap', () => {
    const { bm } = make([[0, 10]], { minBuffer: 1 });
    const h = bm.getBufferHealth(15);
    expect(h.bufferedAhead).toBe(0);
    expect(h.bufferedBehind).toBe(15);
    expect(h.needsMore).toBe(true);
  });
});

describe('getBufferedEnd', () => {
  it('returns the end of the containing range, with 0.5s slack before it', () => {
    const { bm } = make([
      [0, 10],
      [20, 30],
    ]);
    expect(bm.getBufferedEnd(5)).toBe(10);
    expect(bm.getBufferedEnd(19.6)).toBe(30);
    expect(bm.getBufferedEnd(15)).toBe(15);
  });
});

describe('cleanup / clear', () => {
  it('drops data more than bufferBehind seconds old', async () => {
    const { sb, bm } = make(
      [
        [0, 10],
        [20, 100],
      ],
      { bufferBehind: 30 }
    );
    await bm.cleanup(90);
    expect(sb.removed).toEqual([
      [0, 10],
      [20, 60],
    ]);
    expect(sb.ranges).toEqual([[60, 100]]);
  });

  it('waits for an in-flight update before removing', async () => {
    const { sb, bm } = make([[0, 10]], { bufferBehind: 1 });
    sb.updating = true;
    const done = bm.cleanup(50);
    await Promise.resolve();
    expect(sb.removed).toEqual([]);
    sb.settle();
    await done;
    expect(sb.removed).toEqual([[0, 10]]);
  });

  it('rejects when removal errors', async () => {
    const { sb, bm } = make([[0, 10]], { bufferBehind: 1 });
    sb.fail = 'error';
    await expect(bm.cleanup(50)).rejects.toThrow('Failed to remove buffer range');
  });

  it('rejects when remove() throws', async () => {
    const { sb, bm } = make([[0, 10]], { bufferBehind: 1 });
    vi.spyOn(sb, 'remove').mockImplementation(() => {
      throw 'InvalidStateError';
    });
    await expect(bm.cleanup(50)).rejects.toThrow('InvalidStateError');
  });

  it('clear removes everything', async () => {
    const { sb, bm } = make([
      [0, 1],
      [2, 3],
    ]);
    await bm.clear();
    expect(sb.removed).toEqual([
      [0, 1],
      [2, 3],
    ]);
  });
});

describe('handleQuotaExceeded', () => {
  it('frees everything older than 5s behind the playhead', async () => {
    const { sb, bm } = make([
      [0, 10],
      [12, 40],
    ]);
    await expect(bm.handleQuotaExceeded(30)).resolves.toBe(true);
    expect(sb.removed).toEqual([
      [0, 10],
      [12, 25],
    ]);
  });

  it('halves the targets (with floors) when nothing can be freed', async () => {
    const { bm } = make([[28, 40]], { bufferAhead: 30, bufferBehind: 8 });
    await expect(bm.handleQuotaExceeded(30)).resolves.toBe(false);
    expect(bm.getStats()).toMatchObject({ bufferAhead: 15, bufferBehind: 5 });
    await bm.handleQuotaExceeded(30);
    expect(bm.getStats()).toMatchObject({ bufferAhead: 10, bufferBehind: 5 });
  });
});

describe('getStats', () => {
  it('reports ranges with durations', () => {
    const { bm } = make([[1, 4]]);
    expect(bm.getStats()).toMatchObject({
      ranges: [{ start: 1, end: 4, duration: 3 }],
      rangeCount: 1,
    });
  });
});
