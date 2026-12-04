import { vi } from 'vitest';

/**
 * Minimal MSE SourceBuffer for tests: tracks buffered ranges, and
 * appendBuffer/remove flip `updating` and fire `updateend` (or `error`)
 * on the next macrotask, like the real thing.
 */
export class FakeSourceBuffer extends EventTarget {
  updating = false;
  ranges: [number, number][] = [];
  appended: number[] = [];
  removed: [number, number][] = [];
  fail: 'error' | null = null;
  abort = vi.fn();

  get buffered(): TimeRanges {
    const r = this.ranges.map((x) => [...x] as [number, number]);
    return {
      length: r.length,
      start: (i: number) => r[i]![0],
      end: (i: number) => r[i]![1],
    } as TimeRanges;
  }

  private finish(): void {
    this.updating = true;
    setTimeout(() => {
      this.updating = false;
      this.dispatchEvent(new Event(this.fail ?? 'updateend'));
    }, 0);
  }

  appendBuffer(data: ArrayBuffer | ArrayBufferView): void {
    this.appended.push(data.byteLength);
    this.finish();
  }

  remove(start: number, end: number): void {
    this.removed.push([start, end]);
    this.ranges = this.ranges.flatMap(([s, e]): [number, number][] => {
      if (end <= s || start >= e) return [[s, e]];
      const out: [number, number][] = [];
      if (s < start) out.push([s, start]);
      if (end < e) out.push([end, e]);
      return out;
    });
    this.finish();
  }

  /** Finish an externally-started update (when `updating` was set by hand). */
  settle(): void {
    this.updating = false;
    this.dispatchEvent(new Event('updateend'));
  }
}

export const asSourceBuffer = (b: FakeSourceBuffer): SourceBuffer => b as unknown as SourceBuffer;
