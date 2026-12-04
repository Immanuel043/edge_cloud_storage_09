/**
 * ZK Storage Service - Zero-Knowledge File Operations
 *
 * Handles ZK-encrypted file downloads and previews.
 * All decryption happens client-side with the user's master key.
 */

import { ZK_SERVICE_URL } from '../config/constants';
import * as zkEncryptionService from './zkEncryptionService';
import { getWorkerPool } from './zkDecryptWorkerPool';

import { bindingId } from '../utils/zkCryptoV2';
import { apiFetch } from '../utils/apiFetch';
import {
  HttpStatusError,
  abortableSleep,
  isAbortError,
  isRetryableTransferError,
} from '../utils/transferRetry';

/**
 * Chunks fetched+decrypted at once by downloadZKFileStreaming. Bounds memory
 * to roughly 2 × this × chunk size (encrypted + decrypted) instead of the
 * whole file, and avoids opening hundreds of requests for a large file.
 */
const ZK_DOWNLOAD_CONCURRENCY = 4;
// ==================== Type Definitions ====================

/**
 * MIME type for a decrypted preview blob. A blob: URL has the app's origin, so
 * a blob typed as HTML/XHTML/XML or script would run on our origin if it were
 * framed. Those types (and any unparseable value) are shown as plain text.
 * SVG keeps its type because previews show images through <img>, where script
 * does not run; the iframes that could receive one are sandboxed.
 */
export function previewSafeMimeType(mime: string | null | undefined): string {
  const type = (mime ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!type || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)) return 'application/octet-stream';
  if (type === 'image/svg+xml') return type;
  if (/html|xml|javascript|ecmascript/.test(type)) return 'text/plain';
  return type;
}

export interface FileMetadata {
  file_id?: string;
  encrypted_file_key?: string;
  file_key_iv?: string;
  file_size?: number;
  mime_type?: string;
  chunk_size?: number;
  encryption_version?: number;
  /** 1 = encrypted name/file key are AAD-bound to the file id */
  metadata_binding?: number;
}

export interface DownloadResult {
  success?: boolean | undefined;
  fileName?: string | undefined;
  size?: number | undefined;
  blobUrl?: string | undefined;
  blob?: Blob | undefined;
  mimeType?: string | undefined;
}

// ==================== ZK Storage Service Class ====================

class ZKStorageService {
  /**
   * Download one encrypted chunk with bounded exponential-backoff retry.
   * Only transient failures (network, 408/425/429/5xx) are retried; a 401,
   * 403 or 404 fails at once.
   */
  private async _downloadChunkWithRetry(
    fileId: string,
    chunkIndex: number,
    retryCount: number = 0,
    maxRetries: number = 3,
    signal?: AbortSignal
  ): Promise<ArrayBuffer> {
    const retryDelay = 2000; // 2 seconds
    const endpoint = `${ZK_SERVICE_URL}/api/v1/zk/files/${fileId}/chunk/${chunkIndex}`;

    for (let attempt = retryCount; ; attempt++) {
      try {
        // apiFetch: a 401 (JWT expired) raises the session-expired prompt.
        const chunkResponse = await apiFetch(endpoint, {
          credentials: 'include',
          ...(signal ? { signal } : {}),
        });

        if (!chunkResponse.ok) {
          throw new HttpStatusError(chunkResponse.status, chunkResponse.statusText);
        }

        return await chunkResponse.arrayBuffer();
      } catch (error) {
        if (isAbortError(error)) throw error;
        const message = (error as Error).message;

        if (!isRetryableTransferError(error)) {
          throw new Error(`Failed to download chunk ${chunkIndex}: ${message}`);
        }
        if (attempt >= maxRetries) {
          throw new Error(
            `Failed to download chunk ${chunkIndex} after ${maxRetries} retries: ${message}`
          );
        }

        const delay = retryDelay * Math.pow(2, attempt);
        console.log(
          `[ZK Download] Chunk ${chunkIndex} failed, retrying in ${delay}ms (attempt ${
            attempt + 1
          }/${maxRetries})`
        );
        await abortableSleep(delay, signal);
      }
    }
  }

  /**
   * Download ZK-encrypted file with client-side decryption
   */
  async downloadZKFile(
    fileId: string,
    fileName: string,
    metadata: FileMetadata,
    onProgress?: (progress: Record<string, unknown>) => void
  ): Promise<DownloadResult> {
    console.log('[ZK Download] Starting ZK file download:', fileName);

    // 1. Check if ZK session is unlocked
    if (!zkEncryptionService.isZKSessionUnlocked()) {
      throw new Error('ZK session is locked. Please unlock to download encrypted files.');
    }

    try {
      // 2. Decrypt file key with master key
      console.log('[ZK Download] Decrypting file key...');
      const fileKey = zkEncryptionService.prepareFileForDecryption(
        metadata.encrypted_file_key!,
        metadata.file_key_iv!,
        bindingId(fileId, metadata.metadata_binding)
      );

      // 3. Determine number of chunks
      const chunkSize = metadata.chunk_size || 32 * 1024 * 1024; // 32MB default
      const totalChunks = Math.ceil((metadata.file_size || 0) / chunkSize);
      console.log(`[ZK Download] File has ${totalChunks} chunks`);

      // 4. Download and decrypt chunks
      const decryptedChunks: Uint8Array[] = [];

      for (let i = 0; i < totalChunks; i++) {
        // Update progress: downloading stage
        if (onProgress) {
          onProgress({
            currentStage: 'downloading',
            currentChunk: i + 1,
            totalChunks,
            downloadProgress: ((i + 1) / totalChunks) * 100,
            decryptProgress: 0,
            bytesDownloaded: i * chunkSize,
            totalBytes: metadata.file_size,
            isZK: true,
            retrying: false,
          });
        }

        // Download encrypted chunk
        const encryptedChunk = await this._downloadChunkWithRetry(fileId, i, 0, 3);
        console.log(`[ZK Download] Downloaded chunk ${i}: ${encryptedChunk.byteLength} bytes`);

        // Update progress: decrypting stage
        if (onProgress) {
          onProgress({
            currentStage: 'decrypting',
            currentChunk: i + 1,
            totalChunks,
            downloadProgress: 100,
            decryptProgress: ((i + 1) / totalChunks) * 100,
            bytesDownloaded: (i + 1) * chunkSize,
            totalBytes: metadata.file_size,
            chunksDecrypted: i + 1,
            isZK: true,
          });
        }

        // Decrypt chunk with corruption detection (auto-detects V1/V2)
        let decryptedChunk: Uint8Array;
        try {
          decryptedChunk = zkEncryptionService.decryptFileChunk(
            new Uint8Array(encryptedChunk),
            fileKey,
            fileId, // Pass fileId for V2 AAD verification
            i       // Chunk index
          );
          console.log(`[ZK Download] Decrypted chunk ${i}: ${decryptedChunk.length} bytes`);
        } catch (decryptError) {
          // Detect corruption or authentication errors
          const errorMessage = (decryptError as Error).message;
          if (
            errorMessage &&
            (errorMessage.includes('authentication') ||
              errorMessage.includes('corrupted') ||
              errorMessage.includes('tag mismatch') ||
              errorMessage.includes('Decryption failed'))
          ) {
            throw new Error(
              `File corruption detected in chunk ${i}. The file may have been tampered with or corrupted during storage. ` +
                `Please try re-uploading the file or contact support if this persists.`
            );
          }
          // Re-throw other decryption errors
          throw new Error(`Failed to decrypt chunk ${i}: ${errorMessage}`);
        }

        decryptedChunks.push(decryptedChunk);

        // Dispatch progress event (for backward compatibility)
        window.dispatchEvent(
          new CustomEvent('downloadProgress', {
            detail: {
              fileId,
              fileName,
              progress: ((i + 1) / totalChunks) * 100,
              bytesDownloaded: (i + 1) * chunkSize,
              totalBytes: metadata.file_size,
              decrypting: true,
              isZK: true,
            },
          })
        );
      }

      // 5. Assemble decrypted chunks into Blob
      console.log('[ZK Download] Assembling decrypted chunks...');
      const blob = new Blob(decryptedChunks as BlobPart[], {
        type: (metadata as Record<string, unknown>).mime_type as string || 'application/octet-stream',
      });

      // 6. Trigger browser download
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();

      setTimeout(() => {
        try {
          document.body.removeChild(a);
        } catch (_) {
          /* ignore */
        }
        try {
          URL.revokeObjectURL(url);
        } catch (_) {
          /* ignore */
        }
      }, 10000);

      console.log('[ZK Download] ZK file downloaded and decrypted successfully!');

      // Final progress update
      if (onProgress) {
        onProgress({
          currentStage: 'completed',
          currentChunk: totalChunks,
          totalChunks,
          downloadProgress: 100,
          decryptProgress: 100,
          bytesDownloaded: metadata.file_size,
          totalBytes: metadata.file_size,
          chunksDecrypted: totalChunks,
          isZK: true,
        });
      }

      return { success: true, fileName, size: metadata.file_size || 0 };
    } catch (error) {
      console.error('[ZK Download] ZK download failed:', error);
      throw new Error(`ZK download failed: ${(error as Error).message}`);
    }
  }

  /**
   * Download ZK-encrypted file with streaming decryption using Web Workers
   * Performance-optimized version that decrypts chunks in parallel
   */
  async downloadZKFileStreaming(
    fileId: string,
    fileName: string,
    metadata: FileMetadata,
    onProgress?: (progress: Record<string, unknown>) => void
  ): Promise<DownloadResult> {
    console.log('[ZK Download] Starting ZK file download with streaming decryption:', fileName);

    // 1. Check if ZK session is unlocked
    if (!zkEncryptionService.isZKSessionUnlocked()) {
      throw new Error('ZK session is locked. Please unlock to download encrypted files.');
    }

    try {
      // 2. Decrypt file key with master key
      console.log('[ZK Download] Decrypting file key...');
      const fileKey = zkEncryptionService.prepareFileForDecryption(
        metadata.encrypted_file_key!,
        metadata.file_key_iv!,
        bindingId(fileId, metadata.metadata_binding)
      );

      // 3. Determine number of chunks
      const chunkSize = metadata.chunk_size || 32 * 1024 * 1024; // 32MB default
      const totalChunks = Math.ceil((metadata.file_size || 0) / chunkSize);
      console.log(`[ZK Download] File has ${totalChunks} chunks - using parallel decryption`);

      // 4. Initialize worker pool
      const workerPool = getWorkerPool();
      await workerPool.init();

      // 5. Download and decrypt chunks with a bounded window. Each decrypted
      // chunk is wrapped in its own Blob at once, so the plaintext is not held
      // as N live Uint8Arrays in the JS heap; browsers keep large blob data
      // outside it (Chrome pages it to disk). The first failure stops the
      // remaining requests instead of letting them all run on.
      const parts: Blob[] = new Array<Blob>(totalChunks);
      const stop = new AbortController();
      let nextChunk = 0;
      let chunksDecrypted = 0;
      let firstError: unknown = null;

      const worker = async (): Promise<void> => {
        while (!stop.signal.aborted) {
          const chunkIndex = nextChunk++;
          if (chunkIndex >= totalChunks) return;
          try {
            const encryptedChunk = await this._downloadChunkWithRetry(
              fileId,
              chunkIndex,
              0,
              3,
              stop.signal
            );
            console.log(`[ZK Download] Downloaded chunk ${chunkIndex}: ${encryptedChunk.byteLength} bytes`);

            const result = await workerPool.decryptChunk(
              new Uint8Array(encryptedChunk),
              fileKey,
              chunkIndex,
              fileId
            );
            console.log(`[ZK Download] Decrypted chunk ${chunkIndex}: ${result.decryptedChunk.length} bytes`);

            parts[chunkIndex] = new Blob([result.decryptedChunk as BlobPart]);
            chunksDecrypted++;
          } catch (error) {
            if (firstError === null) firstError = error;
            stop.abort();
            return;
          }

          if (onProgress) {
            onProgress({
              currentStage: 'decrypting',
              currentChunk: chunksDecrypted,
              totalChunks,
              downloadProgress: (chunksDecrypted / totalChunks) * 100,
              decryptProgress: (chunksDecrypted / totalChunks) * 100,
              bytesDownloaded: Math.min(chunksDecrypted * chunkSize, metadata.file_size || 0),
              totalBytes: metadata.file_size,
              chunksDecrypted,
              isZK: true,
            });
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(ZK_DOWNLOAD_CONCURRENCY, totalChunks) }, worker)
      );
      if (firstError !== null) throw firstError;

      // 6. Assemble the per-chunk Blobs (no copy of the data) in index order
      console.log('[ZK Download] Assembling decrypted chunks...');
      const blob = new Blob(parts, {
        type: (metadata as Record<string, unknown>).mime_type as string || 'application/octet-stream',
      });

      // 7. Trigger browser download
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();

      setTimeout(() => {
        try {
          document.body.removeChild(a);
        } catch (_) {
          /* ignore */
        }
        try {
          URL.revokeObjectURL(url);
        } catch (_) {
          /* ignore */
        }
      }, 10000);

      console.log('[ZK Download] ZK file downloaded and decrypted successfully with streaming!');

      // Final progress update
      if (onProgress) {
        onProgress({
          currentStage: 'completed',
          currentChunk: totalChunks,
          totalChunks,
          downloadProgress: 100,
          decryptProgress: 100,
          bytesDownloaded: metadata.file_size,
          totalBytes: metadata.file_size,
          chunksDecrypted: totalChunks,
          isZK: true,
        });
      }

      return { success: true, fileName, size: metadata.file_size || 0 };
    } catch (error) {
      console.error('[ZK Download] ZK streaming download failed:', error);
      throw new Error(`ZK streaming download failed: ${(error as Error).message}`);
    }
  }

  /**
   * Preview ZK-encrypted file (returns blob URL for in-browser viewing)
   * Used for previewing ZK-encrypted images, PDFs, and other viewable files
   */
  async previewZKFile(
    fileId: string,
    metadata: FileMetadata,
    onProgress?: (progress: Record<string, unknown>) => void
  ): Promise<DownloadResult> {
    console.log('[ZK Preview] Starting ZK file preview:', fileId);
    console.log('[ZK Preview] Metadata:', {
      hasEncryptedFileKey: !!metadata.encrypted_file_key,
      hasFileKeyIV: !!metadata.file_key_iv,
      fileSize: metadata.file_size,
      chunkSize: metadata.chunk_size,
      encryptedFileKeyLength: metadata.encrypted_file_key?.length,
      fileKeyIVLength: metadata.file_key_iv?.length,
    });

    // 1. Check if ZK session is unlocked
    if (!zkEncryptionService.isZKSessionUnlocked()) {
      throw new Error('ZK session is locked. Please unlock to preview encrypted files.');
    }

    // Validate required metadata
    if (!metadata.encrypted_file_key) {
      throw new Error('Missing encrypted_file_key in file metadata');
    }
    if (!metadata.file_key_iv) {
      throw new Error('Missing file_key_iv in file metadata');
    }

    try {
      // 2. Decrypt file key with master key
      console.log('[ZK Preview] Decrypting file key...');
      const fileKey = zkEncryptionService.prepareFileForDecryption(
        metadata.encrypted_file_key,
        metadata.file_key_iv,
        bindingId(fileId, metadata.metadata_binding)
      );
      console.log('[ZK Preview] File key decrypted, length:', fileKey.length);

      // 3. Determine number of chunks
      const chunkSize = metadata.chunk_size || 32 * 1024 * 1024; // 32MB default
      const totalChunks = Math.ceil((metadata.file_size || 0) / chunkSize);
      console.log(`[ZK Preview] File has ${totalChunks} chunks`);

      // 4. Download and decrypt chunks
      const decryptedChunks: Uint8Array[] = [];

      for (let i = 0; i < totalChunks; i++) {
        // Update progress
        if (onProgress) {
          onProgress({ stage: 'downloading', progress: ((i + 1) / totalChunks) * 50 });
        }

        // Download encrypted chunk
        const encryptedChunk = await this._downloadChunkWithRetry(fileId, i, 0, 3);
        console.log(`[ZK Preview] Downloaded chunk ${i}: ${encryptedChunk.byteLength} bytes, first byte (version): ${new Uint8Array(encryptedChunk)[0]}`);

        // Update progress
        if (onProgress) {
          onProgress({ stage: 'decrypting', progress: 50 + ((i + 1) / totalChunks) * 50 });
        }

        // Decrypt chunk (auto-detects V1/V2)
        try {
          const decryptedChunk = zkEncryptionService.decryptFileChunk(
            new Uint8Array(encryptedChunk),
            fileKey,
            fileId, // Pass fileId for V2 AAD verification
            i       // Chunk index
          );
          console.log(`[ZK Preview] Decrypted chunk ${i}: ${decryptedChunk.length} bytes`);
          decryptedChunks.push(decryptedChunk);
        } catch (decryptError) {
          console.error(`[ZK Preview] Chunk ${i} decryption failed:`, decryptError);
          console.error(`[ZK Preview] Chunk details: size=${encryptedChunk.byteLength}, version=${new Uint8Array(encryptedChunk)[0]}, fileKeyLength=${fileKey.length}`);
          throw decryptError;
        }
      }

      // 5. Assemble decrypted chunks into Blob
      const blob = new Blob(decryptedChunks as BlobPart[], {
        type: previewSafeMimeType((metadata as Record<string, unknown>).mime_type as string),
      });
      const blobUrl = URL.createObjectURL(blob);

      console.log('[ZK Preview] ZK file decrypted successfully for preview');

      if (onProgress) {
        onProgress({ stage: 'complete', progress: 100 });
      }

      return { blobUrl, blob, mimeType: (metadata as Record<string, unknown>).mime_type as string };
    } catch (error) {
      console.error('[ZK Preview] ZK preview failed:', error);
      throw new Error(`ZK preview failed: ${(error as Error).message}`);
    }
  }
}

// Export singleton instance
export const zkStorageService = new ZKStorageService();
