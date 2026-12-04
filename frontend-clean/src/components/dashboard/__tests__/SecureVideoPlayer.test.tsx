import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---- Mocked controller: records instances and lets tests drive callbacks.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  unlocked: true,
  initImpl: null as null | ((c: any) => Promise<boolean>),
}));

vi.mock('../../../services/secureMedia/SecureMediaController', () => {
  class FakeController {
    cb: Record<string, (...a: any[]) => void> = {};
    init = vi.fn((...args: unknown[]) => {
      this.initArgs = args;
      return h.initImpl ? h.initImpl(this) : Promise.resolve(true);
    });
    initArgs: unknown[] = [];
    play = vi.fn(async () => {});
    pause = vi.fn();
    seek = vi.fn();
    lock = vi.fn();
    destroy = vi.fn(async () => {});
    getStats = vi.fn(() => ({ duration: 120 }));
    onReady = (f: () => void) => (this.cb.ready = f);
    onProgress = (f: (p: unknown) => void) => (this.cb.progress = f);
    onBuffering = (f: (b: boolean) => void) => (this.cb.buffering = f);
    onError = (f: (e: unknown) => void) => (this.cb.error = f);
    constructor() {
      h.instances.push(this);
    }
  }
  return {
    SecureMediaController: FakeController,
    MediaErrorCodes: { FETCH_FAILED: 'FETCH_FAILED' },
  };
});

vi.mock('../../../contexts/AuthContext', () => ({
  useAuth: () => ({ zkSessionUnlocked: h.unlocked }),
}));

import SecureVideoPlayer from '../SecureVideoPlayer';
import { useSecureVideoPlayer } from '../../../hooks/useSecureVideoPlayer';

const file = {
  id: 'f1',
  encrypted_file_key: 'efk',
  file_key_iv: 'iv',
  size: 1000,
  chunk_size: 64,
  metadata_binding: 1,
} as any;

const latest = () => h.instances[h.instances.length - 1];

async function renderReady(props: Record<string, unknown> = {}) {
  const utils = render(<SecureVideoPlayer fileId="f1" metadata={file} {...props} />);
  await act(async () => {
    latest().cb.ready();
  });
  return utils;
}

beforeEach(() => {
  h.instances = [];
  h.unlocked = true;
  h.initImpl = null;
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  cleanup(); // unmount while media-element stubs are still in place
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SecureVideoPlayer', () => {
  it('shows loading, then inits the controller with metadata built from the file', async () => {
    render(<SecureVideoPlayer fileId="f1" metadata={file} />);
    expect(screen.getByText('Loading encrypted video...')).toBeInTheDocument();
    const [fileId, video, meta] = latest().initArgs;
    expect(fileId).toBe('f1');
    expect(video).toBeInstanceOf(HTMLVideoElement);
    expect(meta).toEqual({
      encrypted_file_key: 'efk',
      file_key_iv: 'iv',
      file_size: 1000,
      chunk_size: 64,
      metadata_binding: 1,
    });
  });

  it('shows controls once ready and wires them to the controller', async () => {
    await renderReady();
    const c = latest();
    expect(screen.queryByText('Loading encrypted video...')).not.toBeInTheDocument();

    act(() => c.cb.progress({ currentTime: 65, duration: 3700, buffered: 10 }));
    expect(screen.getByText('1:05 / 1:01:40')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Play' })[0]!);
    expect(c.play).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }));
    expect(c.seek).toHaveBeenLastCalledWith(75);
    fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
    expect(c.seek).toHaveBeenLastCalledWith(55);

    const bar = screen.getByTestId('seek-bar');
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 200 } as DOMRect);
    fireEvent.click(bar, { clientX: 50 });
    expect(c.seek).toHaveBeenLastCalledWith(925);

    fireEvent.click(screen.getByRole('button', { name: 'Lock session' }));
    expect(c.lock).toHaveBeenCalled();
    expect(screen.getByText('Session Locked')).toBeInTheDocument();
  });

  it('tracks play/pause from the element and toggles via keyboard', async () => {
    const { container } = await renderReady();
    const c = latest();
    const video = container.querySelector('video')!;

    act(() => {
      video.dispatchEvent(new Event('play'));
    });
    expect(screen.getAllByRole('button', { name: 'Pause' })).toHaveLength(2);
    fireEvent.keyDown(window, { key: ' ' });
    expect(c.pause).toHaveBeenCalled();

    act(() => {
      video.dispatchEvent(new Event('ended'));
    });
    fireEvent.keyDown(window, { key: 'k' });
    expect(c.play).toHaveBeenCalled();

    act(() => c.cb.progress({ currentTime: 30, duration: 100, buffered: 0 }));
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(c.seek).toHaveBeenLastCalledWith(40);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(c.seek).toHaveBeenLastCalledWith(20);
  });

  it('mutes, changes volume and handles Escape', async () => {
    const onClose = vi.fn();
    const { container } = await renderReady({ onClose });
    const video = container.querySelector('video')!;

    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(video.muted).toBe(true);
    expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'm' });
    expect(video.muted).toBe(false);

    fireEvent.change(screen.getByRole('slider', { name: 'Volume' }), { target: { value: '0.4' } });
    expect(video.volume).toBeCloseTo(0.4);
    fireEvent.change(screen.getByRole('slider', { name: 'Volume' }), { target: { value: '0' } });
    expect(video.muted).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('toggles fullscreen and follows fullscreenchange', async () => {
    await renderReady();
    const request = vi.fn();
    const exit = vi.fn();
    (HTMLElement.prototype as any).requestFullscreen = request;
    (document as any).exitFullscreen = exit;
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Enter fullscreen' }));
      expect(request).toHaveBeenCalled();
      fireEvent.keyDown(window, { key: 'f' });
      expect(exit).toHaveBeenCalled();

      Object.defineProperty(document, 'fullscreenElement', { value: document.body, configurable: true });
      act(() => {
        document.dispatchEvent(new Event('fullscreenchange'));
      });
      expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeInTheDocument();
    } finally {
      delete (HTMLElement.prototype as any).requestFullscreen;
      delete (document as any).exitFullscreen;
      delete (document as any).fullscreenElement;
    }
  });

  it('hides controls after 3s of playback and shows them on mouse move', async () => {
    vi.useFakeTimers();
    const { container } = render(<SecureVideoPlayer fileId="f1" metadata={file} />);
    act(() => latest().cb.ready());
    const overlay = () => container.querySelector('.transition-opacity.duration-300')!;
    act(() => {
      container.querySelector('video')!.dispatchEvent(new Event('play'));
    });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(overlay().className).toContain('opacity-0');
    fireEvent.mouseMove(container.firstChild as Element);
    expect(overlay().className).toContain('opacity-100');
    fireEvent.mouseLeave(container.firstChild as Element);
    expect(overlay().className).toContain('opacity-0');
  });

  it('shows buffering and errors; Try Again re-initialises the controller', async () => {
    await renderReady();
    const first = latest();
    act(() => first.cb.buffering(true));
    expect(document.querySelector('.bg-black\\/50')).not.toBeNull();

    act(() => first.cb.error({ code: 'FETCH_FAILED', message: 'network down' }));
    expect(screen.getByText('Playback Error')).toBeInTheDocument();
    expect(screen.getByText('network down')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(first.destroy).toHaveBeenCalled();
    expect(h.instances).toHaveLength(2);
    expect(screen.queryByText('Playback Error')).not.toBeInTheDocument();
    expect(screen.getByText('Loading encrypted video...')).toBeInTheDocument();
  });

  it('shows the locked overlay and never inits while the session is locked', () => {
    h.unlocked = false;
    render(<SecureVideoPlayer fileId="f1" metadata={file} />);
    expect(screen.getByText('Session Locked')).toBeInTheDocument();
    expect(h.instances).toHaveLength(0);
  });
});

describe('useSecureVideoPlayer', () => {
  const meta = { encrypted_file_key: 'k', file_key_iv: 'iv', file_size: 10 };

  function mount(fileId: string | null, m: any) {
    const hook = renderHook(({ id, md }) => useSecureVideoPlayer(id, md), {
      initialProps: { id: fileId, md: m },
    });
    const video = document.createElement('video');
    act(() => hook.result.current.videoRef(video));
    return { ...hook, video };
  }

  it('waits for a file id, metadata and a mounted video', () => {
    const hook = renderHook(() => useSecureVideoPlayer('f', meta));
    expect(h.instances).toHaveLength(0);
    expect(hook.result.current.canPlay).toBe(false);
    mount(null, meta);
    expect(h.instances).toHaveLength(0);
  });

  it('rejects metadata missing encryption fields', () => {
    const { result } = mount('f', { file_size: 1 });
    expect(h.instances).toHaveLength(0);
    expect(result.current.error).toEqual({
      code: 'FETCH_FAILED',
      message: 'Invalid metadata: missing required encryption fields',
    });
  });

  it('reports init rejections, computes progress and exposes stats', async () => {
    h.initImpl = () => Promise.reject(new Error('boom'));
    const { result } = mount('f', meta);
    await act(async () => {});
    expect(result.current.error).toEqual({ code: 'FETCH_FAILED', message: 'boom' });

    act(() => result.current.clearError());
    expect(result.current.error).toBeNull();
    act(() => latest().cb.ready());
    expect(result.current.duration).toBe(120);
    act(() => latest().cb.progress({ currentTime: 30, duration: 120, buffered: 100, bufferedRanges: [[0, 130]] }));
    expect(result.current.progress).toBe(25);
    expect(result.current.bufferProgress).toBe(100);
    expect(result.current.bufferedRanges).toEqual([[0, 130]]);
    expect(result.current.getStats()).toEqual({ duration: 120 });
    expect(result.current.canPlay).toBe(true);
  });

  it('locks the controller when the session locks and cleans up the element', () => {
    const { rerender, result, video } = mount('f', meta);
    const c = latest();
    video.src = 'blob:http://x/abc';
    const revoke = vi.fn();
    vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });
    try {
      h.unlocked = false;
      rerender({ id: 'f', md: meta });
      expect(c.destroy).toHaveBeenCalled();
      expect(revoke).toHaveBeenCalledWith('blob:http://x/abc');
      expect(video.getAttribute('src')).toBe('');
      expect(result.current.isLocked).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not re-init for a new metadata object with the same key fields', () => {
    const { rerender } = mount('f', meta);
    rerender({ id: 'f', md: { ...meta } });
    expect(h.instances).toHaveLength(1);
    rerender({ id: 'f', md: { ...meta, file_size: 11 } });
    expect(h.instances).toHaveLength(2);
  });
});
