import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import requestCache from '../requestCache';

describe('requestCache', () => {
  beforeEach(() => {
    requestCache.clear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.useRealTimers());

  it('shares one in-flight request per key', async () => {
    let release!: (v: string) => void;
    const fn = vi.fn(() => new Promise<string>((r) => (release = r)));
    const a = requestCache.dedupe('k', fn);
    const b = requestCache.dedupe('k', fn);
    expect(requestCache.size()).toEqual({ cache: 0, pending: 1 });
    release('x');
    await expect(a).resolves.toBe('x');
    await expect(b).resolves.toBe('x');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(requestCache.size().pending).toBe(0);
  });

  it('does not cache unless asked', async () => {
    const fn = vi.fn(async () => 1);
    await requestCache.dedupe('k', fn);
    await requestCache.dedupe('k', fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('serves cached data within the TTL and refetches after it', async () => {
    vi.useFakeTimers();
    const fn = vi.fn(async () => 'v');
    await requestCache.dedupe('k', fn, { useCache: true, ttl: 1000 });
    await requestCache.dedupe('k', fn, { useCache: true, ttl: 1000 });
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1500);
    await requestCache.dedupe('k', fn, { useCache: true, ttl: 1000 });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('clears pending entries when the request fails', async () => {
    await expect(requestCache.dedupe('k', () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(requestCache.size().pending).toBe(0);
  });

  it('invalidates by key and by pattern', async () => {
    for (const k of ['files:1', 'files:2', 'user']) {
      await requestCache.dedupe(k, async () => k, { useCache: true });
    }
    requestCache.invalidate('user');
    expect(requestCache.size().cache).toBe(2);
    requestCache.invalidate(/^files:/);
    expect(requestCache.size().cache).toBe(0);
  });
});
