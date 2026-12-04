import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  unlocked: true,
  previewZKFile: vi.fn(),
}));

vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true }) }));
vi.mock('../../../config/constants', () => ({ API_URL: 'http://api.test', ZK_SERVICE_URL: 'http://zk.test' }));
vi.mock('../../../utils/apiFetch', () => ({ apiFetch: (u: string, i?: RequestInit) => fetch(u, i) }));
vi.mock('../../../services/zkStorageService', () => ({ zkStorageService: { previewZKFile: h.previewZKFile } }));
vi.mock('../../../services/zkEncryptionService', () => ({ isZKSessionUnlocked: () => h.unlocked }));
vi.mock('../SecureVideoPlayer', () => ({
  default: ({ fileId }: { fileId: string }) => <div data-testid="secure-player">{fileId}</div>,
}));

import FilePreview from '../FilePreview';

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

const res = (status: number, body: unknown = {}) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    blob: async () => new Blob(['x']),
  }) as Response;

let route: Handler;
let fetchMock: ReturnType<typeof vi.fn>;
let created: string[];
let revoked: string[];

beforeEach(() => {
  h.unlocked = true;
  h.previewZKFile.mockReset();
  route = () => res(200);
  fetchMock = vi.fn((u: string, i?: RequestInit) => route(u, i));
  vi.stubGlobal('fetch', fetchMock);
  created = [];
  revoked = [];
  URL.createObjectURL = vi.fn(() => {
    const u = `blob:preview-${created.length + 1}`;
    created.push(u);
    return u;
  });
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (file: Record<string, unknown>, onClose = vi.fn()) =>
  render(<FilePreview file={{ id: 'f1', name: 'pic.png', mime_type: 'image/png', ...file } as any} onClose={onClose} darkMode={false} />);

const urls = () => fetchMock.mock.calls.map(([u, i]) => `${(i as RequestInit | undefined)?.method ?? 'GET'} ${u}`);

describe('FilePreview images and documents', () => {
  it('loads a large preview, zooms, rotates and closes', async () => {
    const onClose = vi.fn();
    show({}, onClose);
    const img = await screen.findByRole('img', { name: 'pic.png' });
    expect(img).toHaveAttribute('src', 'blob:preview-1');
    expect(urls()).toEqual(['GET http://api.test/api/v1/files/f1/preview?size=large']);

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }));
    expect(screen.getByText('125%')).toBeInTheDocument();
    expect(img.style.transform).toBe('scale(1.25) rotate(90deg)');
    for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(screen.getByText('50%')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    [202, 'Preview is still generating'],
    [409, 'Preview unavailable for this file'],
    [400, 'Preview not available for encrypted files'],
    [404, 'File not found'],
    [401, 'Authentication required'],
    [500, 'Failed to load preview \\(Error 500\\)'],
  ])('shows the HTTP %i preview failure', async (status, text) => {
    route = () => res(status);
    show({});
    expect(await screen.findByText(new RegExp(text))).toBeInTheDocument();
    expect(screen.getByText('Preview may not be available for this file type')).toBeInTheDocument();
  });

  it('shows a retry message when the preview request throws', async () => {
    route = () => Promise.reject(new Error('net'));
    show({});
    expect(await screen.findByText('Failed to load preview. Please try again.')).toBeInTheDocument();
  });

  it('embeds PDFs directly without a preview request', () => {
    show({ name: 'doc.pdf', mime_type: 'application/pdf' });
    expect(screen.getByTitle('doc.pdf')).toHaveAttribute('src', 'http://api.test/api/v1/files/f1/download?inline=true');
    // The browser's PDF viewer does not run in a sandboxed frame.
    expect(screen.getByTitle('doc.pdf')).not.toHaveAttribute('sandbox');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sandboxes a ".pdf" whose stored type is not PDF', () => {
    show({ name: 'evil.pdf', mime_type: 'text/html' });
    expect(screen.getByTitle('evil.pdf')).toHaveAttribute('sandbox', '');
  });

  it('offers a download for spreadsheets', async () => {
    show({ name: 'sheet.xlsx', mime_type: '' });
    const link = await screen.findByRole('link', { name: /Download Spreadsheet/ });
    expect(link).toHaveAttribute('href', 'http://api.test/api/v1/files/f1/download');
  });

  it('shows text files in an iframe using the preview blob', async () => {
    show({ name: 'notes.md', mime_type: 'text/markdown' });
    await waitFor(() => expect(screen.getByTitle('notes.md')).toHaveAttribute('src', 'blob:preview-1'));
    // Text previews may be uploaded HTML; they must never run script on our origin.
    expect(screen.getByTitle('notes.md')).toHaveAttribute('sandbox', '');
  });

  it('plays audio from a fetched blob, and reports failures', async () => {
    const { unmount } = show({ name: 'a.mp3', mime_type: 'audio/mpeg' });
    await waitFor(() => expect(document.body.querySelector('audio')).toHaveAttribute('src', 'blob:preview-1'));
    expect(urls()).toEqual(['GET http://api.test/api/v1/files/f1/download?inline=true']);
    unmount();
    expect(revoked).toContain('blob:preview-1');

    route = () => res(500);
    show({ name: 'a.mp3', mime_type: 'audio/mpeg' });
    expect(await screen.findByText(/Failed to load audio preview/)).toBeInTheDocument();
  });

  it('drops a slow preview of a file the user already moved past', async () => {
    let releaseFirst!: () => void;
    route = (u) =>
      u.includes('/files/old/')
        ? new Promise((r) => (releaseFirst = () => r(res(200))))
        : res(200);
    const { rerender } = show({ id: 'old', name: 'old.png' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    rerender(<FilePreview file={{ id: 'new', name: 'new.png', mime_type: 'image/png' } as any} onClose={vi.fn()} darkMode={false} />);
    const img = await screen.findByRole('img', { name: 'new.png' });
    expect(img).toHaveAttribute('src', 'blob:preview-1');

    await act(async () => releaseFirst());
    expect(screen.getByRole('img', { name: 'new.png' })).toHaveAttribute('src', 'blob:preview-1');
    expect(created).toEqual(['blob:preview-1']); // the stale response made no blob URL
  });
});

describe('FilePreview zero-knowledge files', () => {
  const zk = { is_encrypted: true, encrypted_file_key: 'efk', file_key_iv: 'iv', size: 9, chunk_size: 4, metadata_binding: 1 };

  it('asks to unlock when the ZK session is locked', async () => {
    h.unlocked = false;
    show(zk);
    expect(await screen.findByText(/Session is locked/)).toBeInTheDocument();
    expect(screen.getByText('Unlock your session from the sidebar to view this file.')).toBeInTheDocument();
  });

  it('refuses unsupported encrypted types', async () => {
    show({ ...zk, name: 'x.zip', mime_type: 'application/zip' });
    expect(await screen.findByText(/Preview not available for this encrypted file type/)).toBeInTheDocument();
  });

  it('decrypts client-side with progress and shows the result', async () => {
    let report!: (p: Record<string, unknown>) => void;
    let finish!: () => void;
    h.previewZKFile.mockImplementation((_id: string, _m: unknown, onProgress: typeof report) => {
      report = onProgress;
      return new Promise((r) => (finish = () => r({ blobUrl: 'blob:zk' })));
    });
    show(zk);
    await waitFor(() => expect(h.previewZKFile).toHaveBeenCalled());
    expect(h.previewZKFile.mock.calls[0]!.slice(0, 2)).toEqual([
      'f1',
      { encrypted_file_key: 'efk', file_key_iv: 'iv', file_size: 9, mime_type: 'image/png', chunk_size: 4, metadata_binding: 1 },
    ]);
    act(() => report({ stage: 'decrypting', chunk: 2, totalChunks: 3, progress: 60 }));
    expect(screen.getByText('Decrypting chunk 2/3…')).toBeInTheDocument();
    act(() => report({ stage: 'downloading', chunk: 1, totalChunks: 3, progress: 10 }));
    expect(screen.getByText('Downloading chunk 1/3…')).toBeInTheDocument();

    await act(async () => finish());
    expect(screen.getByRole('img', { name: 'pic.png' })).toHaveAttribute('src', 'blob:zk');
    expect(screen.getByText('Zero-Knowledge Encrypted')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['ZK session locked', /Session is locked/],
    ['bad tag', /Failed to decrypt file for preview/],
  ])('reports decrypt failure "%s"', async (msg, text) => {
    h.previewZKFile.mockRejectedValue(new Error(msg));
    show(zk);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('hands encrypted videos to the secure player', async () => {
    show({ ...zk, name: 'v.mp4', mime_type: 'video/mp4' });
    expect(await screen.findByTestId('secure-player')).toHaveTextContent('f1');
    expect(screen.getByRole('link', { name: 'Download video' })).toHaveAttribute(
      'href',
      'http://zk.test/api/v1/zk/files/f1/download'
    );
  });
});

describe('FilePreview video streaming', () => {
  const video = { name: 'clip.mp4', mime_type: 'video/mp4' };
  const STREAM = 'http://api.test/api/v1/files/f1/download?inline=true&compatible=true';

  const videoRoute = (progress: () => Response | Promise<Response>, head: () => Response = () => res(200)): Handler =>
    (u, i) => {
      if (u.includes('/transcode/progress')) return progress();
      if (u.includes('/preview')) return res(200); // poster thumbnail
      if (i?.method === 'HEAD') return head();
      return res(200);
    };

  it('plays the compatible stream once transcoding is complete', async () => {
    route = videoRoute(() => res(200, { status: 'complete' }));
    show(video);
    await waitFor(() => expect(document.body.querySelector('video')).toHaveAttribute('src', STREAM));
  });

  it('shows transcode progress and polls until complete', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const states = [{ status: 'transcoding', percent: 41.6, fps: 29.7, eta_seconds: 125 }, { status: 'complete' }];
    route = videoRoute(() => res(200, states.shift()));
    show(video);
    expect(await screen.findByText('Preparing browser-compatible copy: 42% (30 fps) - 3 min remaining')).toBeInTheDocument();
    expect(document.body.querySelector('video')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    await waitFor(() => expect(document.body.querySelector('video')).not.toBeNull());
  });

  it('checks the stream directly when transcoding has not started', async () => {
    route = videoRoute(() => res(200, { status: 'not_started' }), () => res(206));
    show(video);
    await waitFor(() => expect(document.body.querySelector('video')).not.toBeNull());
    expect(urls()).toContain(`HEAD ${STREAM}`);
  });

  it('kicks off conversion when the stream answers 202', async () => {
    route = videoRoute(() => res(200, { status: 'not_started' }), () => res(202));
    show(video);
    expect(await screen.findByText(/Preparing a browser-compatible copy/)).toBeInTheDocument();
    expect(urls()).toContain(`GET ${STREAM}`);
    expect(screen.getByRole('link', { name: 'Download Original' })).toHaveAttribute(
      'href',
      'http://api.test/api/v1/files/f1/download?inline=true&original=true'
    );
  });

  it.each([
    ['the stream is unavailable', () => res(500), () => res(503), 'Video stream unavailable (HTTP 503). Retrying...'],
    ['the progress endpoint is missing', () => res(404), () => res(202), /Preparing a browser-compatible copy/],
    ['the network fails', () => Promise.reject(new Error('net')), () => res(200), 'Unable to reach video stream. Retrying...'],
  ])('shows status when %s', async (_l, progress, head, text) => {
    route = videoRoute(progress, head);
    show(video);
    expect(await screen.findByText(text as string | RegExp)).toBeInTheDocument();
  });

  it('surfaces playback errors and Try Again checks the stream again', async () => {
    route = videoRoute(() => res(200, { status: 'complete' }));
    show(video);
    await waitFor(() => expect(document.body.querySelector('video')).not.toBeNull());
    const el = document.body.querySelector('video')!;
    Object.defineProperty(el, 'error', { value: { code: 4 } });
    fireEvent.error(el);
    expect(screen.getByText('Video Still Processing')).toBeInTheDocument();

    const before = fetchMock.mock.calls.filter(([u]) => String(u).includes('/transcode/progress')).length;
    fireEvent.click(screen.getByRole('button', { name: /Try Again/ }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/transcode/progress')).length).toBe(before + 1)
    );
    await waitFor(() => expect(document.body.querySelector('video')).not.toBeNull());
  });

  it.each([
    [1, 'Playback interrupted'],
    [2, 'Connection issue'],
    [3, 'Preparing your video'],
    [99, 'Playback unavailable. Something went wrong'],
    [null, 'Playback unavailable. The video could not be loaded'],
  ])('maps media error code %s', async (code, text) => {
    route = videoRoute(() => res(200, { status: 'complete' }));
    show(video);
    await waitFor(() => expect(document.body.querySelector('video')).not.toBeNull());
    const el = document.body.querySelector('video')!;
    Object.defineProperty(el, 'error', { value: code === null ? null : { code } });
    fireEvent.error(el);
    expect(screen.getByText(new RegExp(text))).toBeInTheDocument();
    expect(screen.getByText('Playback Issue')).toBeInTheDocument();
  });
});
