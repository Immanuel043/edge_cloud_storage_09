import React from 'react';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageContextValue } from '../types';

const auth = vi.hoisted(() => ({ value: { isAuthenticated: true, loading: false, token: 'tok' as string | null } }));
const storage = vi.hoisted(() => ({
  getFiles: vi.fn(),
  getFolders: vi.fn(),
  getStorageStats: vi.fn(),
  deleteFile: vi.fn(),
  createFolder: vi.fn(),
  createShareLink: vi.fn(),
  getTrash: vi.fn(),
  restoreFromTrash: vi.fn(),
  permanentDelete: vi.fn(),
  emptyTrash: vi.fn(),
}));
const upload = vi.hoisted(() => ({
  uploadFile: vi.fn(),
  resumeUpload: vi.fn(),
  getServerUploadStatus: vi.fn(),
}));
const download = vi.hoisted(() => ({ downloadFile: vi.fn() }));
const offline = vi.hoisted(() => ({
  getCachedFiles: vi.fn(),
  getCachedFolders: vi.fn(),
  getCachedStats: vi.fn(),
  getLastSyncedAt: vi.fn(),
  cacheFiles: vi.fn(),
  cacheFolders: vi.fn(),
  cacheStats: vi.fn(),
  saveSyncTimestamp: vi.fn(),
}));

vi.mock('../../AuthContext', () => ({ useAuth: () => auth.value }));
vi.mock('../../../services/storageService', () => ({ storageService: storage }));
vi.mock('../../../services/normalUploadService', () => ({ normalUploadService: upload }));
vi.mock('../../../services/normalDownloadService', () => ({ normalDownloadService: download }));
vi.mock('../../../services/websocketService', () => ({
  websocketService: { on: () => () => {}, send: vi.fn(), isConnected: true },
}));
vi.mock('../../../utils/offlineStorage', () => ({ offlineDB: offline }));
vi.mock('../../../config/constants', () => ({ API_URL: 'http://api.test' }));

import { NormalStorageProvider, useNormalStorage } from '../NormalStorageContext';
import { TransientUploadError } from '../../../utils/uploadErrors';

const file = (id: string, folder_id: string | null = null) => ({
  id,
  name: `${id}.txt`,
  size: 10,
  mime_type: 'text/plain',
  created_at: 'c',
  updated_at: 'u',
  folder_id,
});
const folder = (id: string) => ({ id, name: id, parent_id: null, created_at: 'c' });
const stats = { quota: 100, used: 1, files_count: 3 };

/** Storage mock that serves per-folder listings. */
let listings: Record<string, { files: unknown[]; folders: unknown[] }>;
const key = (f: string | null) => f ?? 'root';

let ctx: StorageContextValue;
function Probe(): null {
  ctx = useNormalStorage();
  return null;
}

async function mount() {
  const utils = render(
    <NormalStorageProvider>
      <Probe />
    </NormalStorageProvider>
  );
  await waitFor(() => expect(ctx.storageStats).not.toBeNull());
  return utils;
}

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  auth.value = { isAuthenticated: true, loading: false, token: 'tok' };
  listings = { root: { files: [file('a'), file('b')], folders: [folder('F1')] }, F1: { files: [file('c', 'F1')], folders: [] } };
  for (const m of [...Object.values(storage), ...Object.values(upload), ...Object.values(download), ...Object.values(offline)]) m.mockReset();
  storage.getFiles.mockImplementation(async (_t: string, f: string | null) => listings[key(f)]!.files);
  storage.getFolders.mockImplementation(async (_t: string, f: string | null) => listings[key(f)]!.folders);
  storage.getStorageStats.mockResolvedValue(stats);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ids = () => ctx.files.map((f) => f.id);

describe('loading', () => {
  it('loads the root, normalises stats and caches for offline use', async () => {
    await mount();
    await waitFor(() => expect(ctx.lastSyncedAt).not.toBeNull());
    expect(ids()).toEqual(['a', 'b']);
    expect(ctx.folders.map((f) => f.id)).toEqual(['F1']);
    expect(ctx.storageStats).toMatchObject({ total: 100, files_count: 3 });
    expect(offline.cacheFiles).toHaveBeenCalledWith(listings.root!.files);
    expect(ctx.getAllItems().map((i) => i.id)).toEqual(['F1', 'a', 'b']);
  });

  it('does nothing until auth has loaded, and without a token', async () => {
    auth.value = { isAuthenticated: true, loading: true, token: 'tok' };
    const { rerender } = render(
      <NormalStorageProvider>
        <Probe />
      </NormalStorageProvider>
    );
    expect(storage.getFiles).not.toHaveBeenCalled();
    auth.value = { isAuthenticated: false, loading: false, token: null };
    rerender(
      <NormalStorageProvider>
        <Probe />
      </NormalStorageProvider>
    );
    await act(async () => ctx.loadFiles());
    expect(storage.getFiles).not.toHaveBeenCalled();
  });

  it('navigates into folders and reloads the same folder on re-navigation', async () => {
    await mount();
    act(() => ctx.navigateToFolder('F1', 'Folder one'));
    await waitFor(() => expect(ids()).toEqual(['c']));
    expect(ctx.currentFolder).toBe('F1');
    expect(ctx.currentFolderName).toBe('Folder one');

    storage.getFiles.mockClear();
    act(() => ctx.navigateToFolder('F1'));
    await waitFor(() => expect(storage.getFiles).toHaveBeenCalledWith('tok', 'F1'));
  });

  it('ignores a slow listing for a folder the user already left', async () => {
    await mount();
    const slowRoot = deferred<unknown[]>();
    storage.getFiles.mockImplementation(async (_t: string, f: string | null) =>
      f === null ? slowRoot.promise : listings[key(f)]!.files
    );
    act(() => {
      void ctx.loadFiles(null); // slow root reload in flight…
    });
    act(() => ctx.navigateToFolder('F1')); // …user opens F1 meanwhile
    await waitFor(() => expect(ids()).toEqual(['c']));
    await act(async () => slowRoot.resolve([file('stale')]));
    expect(ids()).toEqual(['c']);
  });

  it('a failed offline-cache write does not count as a failed load', async () => {
    offline.cacheFiles.mockRejectedValue(new Error('quota'));
    await mount();
    expect(ids()).toEqual(['a', 'b']);
    expect(console.error).toHaveBeenCalledWith('[Normal] Failed to cache files offline:', expect.any(Error));
  });

  it('loads cached data when offline and tracks online/offline events', async () => {
    offline.getCachedFiles.mockResolvedValue([file('cached')]);
    offline.getCachedFolders.mockResolvedValue([]);
    offline.getCachedStats.mockResolvedValue({ total: 5 });
    offline.getLastSyncedAt.mockResolvedValue('2026-01-01');
    await mount();

    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    await waitFor(() => expect(ids()).toEqual(['cached']));
    expect(ctx.isOnline).toBe(false);
    expect(ctx.lastSyncedAt).toBe('2026-01-01');

    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(ids()).toEqual(['a', 'b']));
  });

  it('tolerates offline-cache read errors', async () => {
    offline.getCachedFiles.mockRejectedValue(new Error('idb'));
    await mount();
    await act(async () => ctx.loadOfflineData());
    expect(console.error).toHaveBeenCalledWith('[Normal] Failed to load offline data:', expect.any(Error));
  });
});

describe('refreshFiles', () => {
  it('retries failed loads and succeeds on a later attempt', async () => {
    await mount();
    storage.getFiles.mockClear();
    vi.useFakeTimers();
    storage.getFiles
      .mockRejectedValueOnce(new Error('503'))
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce([file('z')]);
    const p = ctx.refreshFiles();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    await act(async () => p);
    expect(storage.getFiles).toHaveBeenCalledTimes(3);
    expect(ids()).toEqual(['z']);
  });

  it('gives up after 3 attempts without throwing, and allows a later refresh', async () => {
    await mount();
    storage.getFiles.mockClear();
    vi.useFakeTimers();
    storage.getFiles.mockRejectedValue(new Error('down'));
    const p = ctx.refreshFiles();
    void ctx.refreshFiles(); // concurrent call is ignored
    await vi.advanceTimersByTimeAsync(3000);
    await expect(p).resolves.toBeUndefined();
    expect(storage.getFiles).toHaveBeenCalledTimes(3);
    expect(console.error).toHaveBeenCalledWith('[Normal] Refresh failed after 3 attempts:', expect.any(Error));

    storage.getFiles.mockResolvedValue([file('ok')]);
    await act(async () => ctx.refreshFiles());
    expect(ids()).toEqual(['ok']);
  });

  it('refreshAll reloads files and stats', async () => {
    await mount();
    storage.getStorageStats.mockClear();
    await act(async () => ctx.refreshAll());
    expect(storage.getStorageStats).toHaveBeenCalledTimes(2);
  });
});

describe('uploads', () => {
  const blob = () => new File(['hello'], 'up.txt', { type: 'text/plain' });

  it('uploads into the current folder, reports progress and shows the file', async () => {
    await mount();
    upload.uploadFile.mockImplementation(async (_f: File, opts: any) => {
      opts.onSessionCreated('srv-1', 5, 1, 'chunked');
      opts.onProgress({ progress: 50, bytesUploaded: 2, totalBytes: 5, chunksUploaded: 0, totalChunks: 1 });
      opts.onChunkComplete(0, 1, 1);
      expect(localStorage.getItem('upload_checkpoint_up.txt_5')).toContain('srv-1');
      listings.root!.files = [file('new'), ...listings.root!.files];
      return { file_id: 'new' };
    });
    const onProgress = vi.fn();
    let res: unknown;
    await act(async () => {
      res = await ctx.uploadFile(blob(), onProgress);
    });
    expect(res).toEqual({ success: true, fileId: 'new', encrypted: false, serverUploadId: 'srv-1' });
    expect(upload.uploadFile.mock.calls[0]![1].folderId).toBeNull();
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ progress: 50, status: 'uploading' }));
    await waitFor(() => expect(ids()).toEqual(['new', 'a', 'b']));
    expect(localStorage.getItem('upload_checkpoint_up.txt_5')).toBeNull();
  });

  it('does not add a finished upload to a different folder the user moved to', async () => {
    await mount();
    const done = deferred<{ file_id: string }>();
    upload.uploadFile.mockReturnValue(done.promise);
    let p!: Promise<unknown>;
    act(() => {
      p = ctx.uploadFile(blob());
    });
    act(() => ctx.navigateToFolder('F1'));
    await waitFor(() => expect(ids()).toEqual(['c']));
    await act(async () => {
      done.resolve({ file_id: 'new' });
      await p;
    });
    // The background reconcile reloads the folder shown now (F1), not the
    // root the upload started from, and the new file is not injected here.
    await waitFor(() => expect(storage.getFiles).toHaveBeenLastCalledWith('tok', 'F1'));
    await act(async () => {});
    expect(ids()).toEqual(['c']);
  });

  it('keeps the checkpoint on network and transient errors, clears it otherwise', async () => {
    await mount();
    for (const [err, kept] of [
      [new Error('Internet connection lost'), true],
      [new TransientUploadError('later'), true],
      [new Error('400 bad'), false],
    ] as const) {
      localStorage.clear();
      upload.uploadFile.mockImplementation(async (_f: File, opts: any) => {
        opts.onSessionCreated('srv', 5, 1, 'chunked');
        throw err;
      });
      await expect(ctx.uploadFile(blob())).rejects.toBe(err);
      expect(localStorage.getItem('upload_checkpoint_up.txt_5') !== null).toBe(kept);
    }
  });

  const saveCheckpoint = (over: Record<string, unknown> = {}) =>
    localStorage.setItem(
      'upload_checkpoint_up.txt_5',
      JSON.stringify({ serverUploadId: 'srv-9', fileName: 'up.txt', fileSize: 5, folderId: 'F1', savedAt: Date.now(), ...over })
    );

  it('resumes a checkpointed upload into its original folder', async () => {
    await mount();
    saveCheckpoint();
    upload.getServerUploadStatus.mockResolvedValue({ total_chunks: 4, chunk_size: 2, uploaded_chunks: [0, 1], missing_chunks: [2, 3] });
    upload.resumeUpload.mockImplementation(async (_f: File, _id: string, _s: unknown, opts: any) => {
      opts.onChunkComplete(2, 3, 4);
      return { file_id: 'resumed' };
    });
    const onProgress = vi.fn();
    let res: any;
    await act(async () => {
      res = await ctx.uploadFile(blob(), onProgress);
    });
    expect(res).toMatchObject({ success: true, fileId: 'resumed', serverUploadId: 'srv-9' });
    expect(upload.resumeUpload.mock.calls[0]![3].folderId).toBe('F1');
    expect(upload.uploadFile).not.toHaveBeenCalled();
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ progress: 75, chunksUploaded: 3 }));
    // Shown folder is root, so the file uploaded into F1 is not injected here.
    expect(ids()).not.toContain('resumed');
  });

  it('refuses to start over while the server status is unknown', async () => {
    await mount();
    saveCheckpoint();
    upload.getServerUploadStatus.mockResolvedValue('unknown');
    await expect(ctx.uploadFile(blob())).rejects.toBeInstanceOf(TransientUploadError);
    expect(upload.uploadFile).not.toHaveBeenCalled();
  });

  it('starts fresh when the resume fails, the session is gone, or the checkpoint expired', async () => {
    await mount();
    upload.uploadFile.mockResolvedValue({ file_id: 'fresh' });

    saveCheckpoint();
    upload.getServerUploadStatus.mockResolvedValue({ total_chunks: 2, chunk_size: 2, uploaded_chunks: [0], missing_chunks: [1] });
    upload.resumeUpload.mockRejectedValue(new Error('410 gone'));
    await act(async () => ctx.uploadFile(blob()));

    saveCheckpoint();
    upload.getServerUploadStatus.mockResolvedValue(null);
    await act(async () => ctx.uploadFile(blob()));

    saveCheckpoint({ savedAt: Date.now() - 25 * 3600 * 1000 });
    upload.getServerUploadStatus.mockClear();
    await act(async () => ctx.uploadFile(blob()));
    expect(upload.getServerUploadStatus).not.toHaveBeenCalled();

    expect(upload.uploadFile).toHaveBeenCalledTimes(3);
  });

  it('keeps the checkpoint when the resume loses the connection', async () => {
    await mount();
    saveCheckpoint();
    upload.getServerUploadStatus.mockResolvedValue({ total_chunks: 2, chunk_size: 2, uploaded_chunks: [0], missing_chunks: [1] });
    upload.resumeUpload.mockRejectedValue(new Error('Internet connection lost'));
    await expect(ctx.uploadFile(blob())).rejects.toThrow('Internet connection lost');
    expect(localStorage.getItem('upload_checkpoint_up.txt_5')).not.toBeNull();
  });
});

describe('file operations', () => {
  it('require a token', async () => {
    await mount();
    auth.value = { ...auth.value, token: null };
    const { result } = renderHook(() => useNormalStorage(), { wrapper: NormalStorageProvider });
    const c = result.current;
    await expect(c.uploadFile(new File([], 'x'))).rejects.toThrow('No authentication token');
    await expect(c.downloadFile('a', 'a')).rejects.toThrow('No authentication token');
    await expect(c.deleteFile('a')).rejects.toThrow('No authentication token');
    await expect(c.createFolder('n')).rejects.toThrow('No authentication token');
    await expect(c.createShareLink('a')).rejects.toThrow('No authentication token');
    await expect(c.bulkDelete(['a'])).rejects.toThrow('No authentication token');
  });

  it('downloads with mapped progress and rethrows failures', async () => {
    await mount();
    download.downloadFile.mockImplementation(async (_id: string, _n: string, opts: any) => {
      opts.onProgress({ bytesDownloaded: 1, totalBytes: 2, progress: 50 });
    });
    const onProgress = vi.fn();
    await ctx.downloadFile('a', 'a.txt', onProgress);
    expect(onProgress).toHaveBeenCalledWith({ bytesDownloaded: 1, totalBytes: 2, progress: 50, status: 'downloading' });
    download.downloadFile.mockRejectedValue(new Error('net'));
    await expect(ctx.downloadFile('a', 'a.txt')).rejects.toThrow('net');
  });

  it('deletes a file, reloads and drops it from the selection', async () => {
    await mount();
    act(() => ctx.selectFile('a', 1, false, false));
    listings.root!.files = [file('b')];
    await act(async () => ctx.deleteFile('a'));
    expect(storage.deleteFile).toHaveBeenCalledWith('tok', 'a');
    expect(ids()).toEqual(['b']);
    expect(ctx.selectedFiles.size).toBe(0);

    storage.deleteFile.mockRejectedValue(new Error('403'));
    await expect(ctx.deleteFile('b')).rejects.toThrow('403');
  });

  it('creates folders in the current folder and share links', async () => {
    await mount();
    await act(async () => ctx.createFolder('New'));
    expect(storage.createFolder).toHaveBeenCalledWith('tok', 'New', null);
    storage.createShareLink.mockResolvedValue({ share_link: 'http://s/x' });
    await expect(ctx.createShareLink('a', { expires_in_hours: 1 } as any)).resolves.toEqual({ share_link: 'http://s/x' });
    storage.createFolder.mockRejectedValue(new Error('dup'));
    await expect(ctx.createFolder('New')).rejects.toThrow('dup');
    storage.createShareLink.mockRejectedValue(new Error('no'));
    await expect(ctx.createShareLink('a')).rejects.toThrow('no');
  });

  it('bulk deletes files in one request and folders one by one', async () => {
    await mount();
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/files/bulk-delete')) {
        expect(JSON.parse(String(init.body))).toEqual({ file_ids: ['a', 'b'] });
        return { ok: true, json: async () => ({ deleted: 2, freed_space: 20 }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    let res: unknown;
    await act(async () => {
      res = await ctx.bulkDelete(['a', 'F1', 'b'], { force: true });
    });
    expect(res).toEqual({ deleted: 3, freed_space: 20 });
    expect(fetchMock).toHaveBeenCalledWith('http://api.test/api/v1/folders/F1?force=true', expect.objectContaining({ method: 'DELETE' }));
  });

  it('bulk delete reports folder failures and file request errors', async () => {
    await mount();
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ detail: 'Folder not empty' }) });
    await expect(ctx.bulkDelete(['F1'])).rejects.toThrow('Folder not empty');
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => Promise.reject(new Error('html')) });
    await expect(ctx.bulkDelete(['F1'])).rejects.toThrow('Failed to delete folder F1');
    fetchMock.mockResolvedValueOnce({ ok: false, statusText: 'Server Error' });
    await expect(ctx.bulkDelete(['a'])).rejects.toThrow('Bulk delete failed: Server Error');
  });

  it('trash operations delegate to the storage service', async () => {
    await mount();
    storage.getTrash.mockResolvedValue([file('t')]);
    await expect(ctx.getTrash()).resolves.toEqual([file('t')]);
    await act(async () => ctx.restoreFromTrash('t'));
    expect(storage.restoreFromTrash).toHaveBeenCalledWith('t');
    await ctx.permanentDelete('t');
    await ctx.emptyTrash();
    expect(storage.permanentDelete).toHaveBeenCalledWith('t');
    expect(storage.emptyTrash).toHaveBeenCalled();
  });

  it('migration helpers are no-ops in normal mode', async () => {
    await mount();
    await expect(ctx.migrateFile({} as any)).resolves.toMatchObject({ skipped: true });
    await expect(ctx.migrateAllFiles()).resolves.toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect(ctx.isMigrationPromptDismissed()).toBe(true);
    ctx.dismissMigrationPrompt();
    await ctx.updateMigrationStats();
    await ctx.loadDedupStats();
  });
});

describe('selection', () => {
  it('supports single, ctrl-toggle, shift-range (files only), select all and clear', async () => {
    await mount();
    // Items are [F1, a, b]: index 0 is a folder.
    act(() => ctx.selectFile('a', 1, false, false));
    expect([...ctx.selectedFiles]).toEqual(['a']);
    act(() => ctx.selectFile('b', 2, true, false));
    expect([...ctx.selectedFiles].sort()).toEqual(['a', 'b']);
    act(() => ctx.selectFile('b', 2, true, false));
    expect([...ctx.selectedFiles]).toEqual(['a']);

    act(() => ctx.selectFile('F1', 0, false, false));
    act(() => ctx.selectFile('b', 2, false, true));
    expect([...ctx.selectedFiles].sort()).toEqual(['F1', 'a', 'b']);

    act(() => ctx.clearSelection());
    expect(ctx.selectedFiles.size).toBe(0);
    expect(ctx.lastClickedIndex).toBeNull();
    act(() => ctx.selectAll());
    expect([...ctx.selectedFiles]).toEqual(['a', 'b']);
  });

  it('useNormalStorage throws outside the provider', () => {
    expect(() => renderHook(() => useNormalStorage())).toThrow('within NormalStorageProvider');
  });
});

void React;
