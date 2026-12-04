/**
 * ZK Upload Service - Zero-Knowledge Encrypted File Uploads
 *
 * Features:
 * - Client-side encryption before upload (AES-256-GCM with HKDF)
 * - Parallel chunk uploads (configurable concurrency)
 * - Automatic retry with exponential backoff
 * - Progress tracking per chunk
 * - V2 encryption with AAD for tamper protection
 * - Encrypted filename support
 * - Encrypted thumbnail support
 */

import * as zkEncryptionService from './zkEncryptionService';
import { ZK_SERVICE_URL } from '../config/constants';
import { generateEncryptedThumbnail, supportsThumbnail } from '../utils/zkThumbnails';
import { generateUploadId } from '../utils/zkCrypto';
import { METADATA_BINDING_V1 } from '../utils/zkCryptoV2';
import { apiFetch } from '../utils/apiFetch';
import {
  HttpStatusError,
  abortableSleep,
  isAbortError,
  isRetryableTransferError,
  linkedAbortController,
} from '../utils/transferRetry';

const API_BASE_URL = ZK_SERVICE_URL;

// ==================== Type Definitions ====================

interface UploadInitZKRequest {
  upload_id: string;
  file_id: string;
  metadata_binding: number;
  encrypted_file_name: string;
  file_name_iv: string;
  file_size: number;
  mime_type: string;
  encrypted_file_key: string;
  file_key_iv: string;
  encryption_algorithm: string;
  encryption_version: number;
  chunk_size: number;
  parent_folder_id: string | null;
  encrypted_thumbnail: string | null;
  thumbnail_iv: string | null;
}

interface UploadInitResponse {
  upload_id: string;
  file_id: string;
  chunk_size: number;
  max_chunks: number;
  storage_upload_id: string;
  // Frontend-computed fields
  storage_strategy?: 'inline' | 'single' | 'chunked';
  total_chunks?: number;
}

interface UploadInitZKResponse extends UploadInitResponse {
  zkEnabled: true;
  fileKey: Uint8Array;
  storage_strategy: 'inline' | 'single' | 'chunked';
  total_chunks: number;
}

interface UploadProgressData {
  progress: number;
  bytesUploaded: number;
  totalBytes: number;
  speed: number;
  elapsed: number;
  eta: number;
}

interface UploadOptions {
  concurrency?: number;
  onProgress?: (data: UploadProgressData) => void;
  onChunkComplete?: (chunkIndex: number, uploadedCount: number, totalChunks: number) => void;
  onError?: (error: Error) => void;
  folderId?: string | null;
  generateThumbnail?: boolean;
  /** Aborting it cancels the upload (as does cancelUpload(uploadId)). */
  signal?: AbortSignal;
}

// Extended progress data for ZK uploads (includes encryption status)
export interface ZKUploadProgressData extends UploadProgressData {
  status?: string;
  uploadId?: string;
  chunk?: number;
  totalChunks?: number;
}

interface UploadContext {
  uploadId: string;
  fileId: string; // Used for V2 encryption AAD binding
  file: File;
  strategy: 'inline' | 'single' | 'chunked';
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: Set<number>;
  startTime: number;
  bytesUploaded: number;
  onProgress?: ((data: UploadProgressData) => void) | undefined;
  onChunkComplete?: ((chunkIndex: number, uploadedCount: number, totalChunks: number) => void) | undefined;
  onError?: ((error: Error) => void) | undefined;
  fileKey: Uint8Array;
  /** Aborted by cancelUpload() or the caller's signal; stops every request. */
  abortController: AbortController;
}

interface UploadCompleteResponse {
  file_id: string;
  file_name: string;
  file_size: number;
  mime_type?: string;
  created_at?: string;
}

interface ChunkUploadResponse {
  chunk_index: number;
  success: boolean;
}

// ==================== ZK Upload Service Class ====================

class ZKUploadService {
  private activeUploads: Map<string, UploadContext>;
  private defaultConcurrency: number;
  private maxRetries: number;
  private retryDelay: number;

  constructor() {
    this.activeUploads = new Map();
    this.defaultConcurrency = 4; // Upload 4 chunks in parallel
    this.maxRetries = 3;
    this.retryDelay = 1000; // Start with 1 second
  }

  /**
   * Initialize a new ZK upload session
   * - Generates uploadId for V2 AAD binding
   * - Generates and encrypts file key
   * - Encrypts filename
   * - Optionally generates encrypted thumbnail
   */
  async initUpload(
    file: File,
    folderId: string | null = null,
    options: { generateThumbnail?: boolean } = {}
  ): Promise<UploadInitZKResponse> {
    console.log('[ZK Upload] Initializing V2 encrypted upload:', file.name);

    // Generate uploadId FIRST for V2 AAD binding
    const uploadId = generateUploadId();
    console.log('[ZK Upload] Generated uploadId for V2 AAD:', uploadId);

    // Choose the file id up front so the encrypted file key and filename can be
    // AAD-bound to it (the server cannot later swap them between files).
    const fileId = crypto.randomUUID();

    // Generate file key and encrypt with master key
    const zkPrepResult = await zkEncryptionService.prepareFileForEncryption(file, null, fileId);
    const { fileKey, encryptedFileKey, fileKeyIV } = zkPrepResult;

    // Encrypt filename with master key
    const { encryptedFilename, filenameIV } = zkEncryptionService.encryptFilename(file.name, fileId);

    // Generate encrypted thumbnail (if supported and requested)
    let encryptedThumbnail: string | null = null;
    let thumbnailIV: string | null = null;

    if (options.generateThumbnail !== false && supportsThumbnail(file.type)) {
      try {
        const thumbnailResult = await generateEncryptedThumbnail(file, fileKey);
        if (thumbnailResult) {
          encryptedThumbnail = thumbnailResult.encryptedThumbnail;
          thumbnailIV = thumbnailResult.iv;
          console.log('[ZK Upload] Generated encrypted thumbnail');
        }
      } catch (thumbnailError) {
        console.warn('[ZK Upload] Thumbnail generation failed:', thumbnailError);
      }
    }

    // Call ZK upload init endpoint with pre-generated uploadId
    const requestBody: UploadInitZKRequest = {
      upload_id: uploadId,
      file_id: fileId,
      metadata_binding: METADATA_BINDING_V1,
      encrypted_file_name: encryptedFilename,
      file_name_iv: filenameIV,
      file_size: file.size,
      mime_type: file.type,
      encrypted_file_key: encryptedFileKey,
      file_key_iv: fileKeyIV,
      encryption_algorithm: 'AES-256-GCM',
      encryption_version: 2, // V2 encryption (HKDF + AAD)
      chunk_size: 1024 * 1024, // 1MB chunks
      parent_folder_id: folderId,
      encrypted_thumbnail: encryptedThumbnail,
      thumbnail_iv: thumbnailIV,
    };

    const response = await fetch(`${API_BASE_URL}/api/v1/zk/upload/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const error = (await response.json()) as { detail?: string };
      throw new Error(error.detail || 'Failed to initialize ZK upload');
    }

    const initData = (await response.json()) as UploadInitResponse;
    if (initData.file_id.toLowerCase() !== fileId) {
      // The name and key are bound to fileId; any other id would make them undecryptable.
      throw new Error('ZK upload init returned an unexpected file id');
    }

    // Compute total_chunks from file size and chunk_size
    const chunkSize = initData.chunk_size || 1024 * 1024;
    const totalChunks = Math.ceil(file.size / chunkSize);

    // IMPORTANT: Use the backend's upload_id (UUID format with dashes)
    // The backend converts our hex string to proper UUID format
    // We must use the backend's version for subsequent requests
    console.log('[ZK Upload] Backend returned upload_id:', initData.upload_id);

    // Return with ZK metadata
    // Always use chunked upload strategy (direct upload endpoint doesn't exist)
    return {
      ...initData,
      // Use backend's upload_id - it's the one stored in the database
      storage_strategy: 'chunked' as const, // Always use chunked upload
      total_chunks: totalChunks,
      zkEnabled: true,
      fileKey, // Keep file key in memory for chunk encryption
    };
  }

  /**
   * Upload file with parallel chunks and client-side encryption
   *
   * @param file - File to upload
   * @param options - Upload options
   * @returns Upload result with file_id
   */
  async uploadFile(file: File, options: UploadOptions = {}): Promise<UploadCompleteResponse> {
    const {
      concurrency = this.defaultConcurrency,
      onProgress,
      onChunkComplete,
      onError,
      folderId = null,
      generateThumbnail = true,
      signal,
    } = options;

    const { controller: abortController, dispose } = linkedAbortController(signal);
    let uploadId: string | null = null;

    try {
      // Report initial progress
      if (onProgress) {
        (onProgress as (data: ZKUploadProgressData) => void)({
          progress: 0,
          bytesUploaded: 0,
          totalBytes: file.size,
          speed: 0,
          elapsed: 0,
          eta: 0,
          status: 'Encrypting file (V2)...',
        });
      }

      // Step 1: Initialize upload (encrypts file key, filename, thumbnail)
      const initData = await this.initUpload(file, folderId, { generateThumbnail });
      const { upload_id, file_id, storage_strategy, chunk_size, total_chunks, fileKey } = initData;
      uploadId = upload_id;
      console.log('[ZK Upload] Got upload_id:', upload_id, 'file_id:', file_id);
      if (abortController.signal.aborted) {
        throw new DOMException('Upload cancelled', 'AbortError');
      }

      // Report encryption complete
      if (onProgress) {
        (onProgress as (data: ZKUploadProgressData) => void)({
          progress: 10,
          bytesUploaded: 0,
          totalBytes: file.size,
          speed: 0,
          elapsed: 0,
          eta: 0,
          status: 'Initializing upload...',
          uploadId: upload_id,
        });
      }

      // Create upload context
      const uploadContext: UploadContext = {
        uploadId: upload_id,
        fileId: file_id, // Use file_id for V2 encryption AAD binding
        file,
        strategy: storage_strategy,
        chunkSize: chunk_size,
        totalChunks: total_chunks,
        uploadedChunks: new Set(),
        startTime: Date.now(),
        bytesUploaded: 0,
        onProgress,
        onChunkComplete,
        onError,
        fileKey, // File key for chunk encryption
        abortController,
      };

      this.activeUploads.set(upload_id, uploadContext);

      // Step 2: Upload encrypted chunks (initUpload always picks 'chunked';
      // the ZK service has no direct-upload endpoint)
      await this._uploadChunked(uploadContext, concurrency);

      // Report finalizing
      if (onProgress) {
        (onProgress as (data: ZKUploadProgressData) => void)({
          progress: 95,
          bytesUploaded: file.size,
          totalBytes: file.size,
          speed: 0,
          elapsed: (Date.now() - uploadContext.startTime) / 1000,
          eta: 0,
          status: 'Finalizing upload...',
          uploadId: upload_id,
        });
      }

      // Step 3: Complete upload
      const result = await this._completeUpload(upload_id, total_chunks, abortController.signal);

      // Report complete
      if (onProgress) {
        (onProgress as (data: ZKUploadProgressData) => void)({
          progress: 100,
          bytesUploaded: file.size,
          totalBytes: file.size,
          speed: 0,
          elapsed: (Date.now() - uploadContext.startTime) / 1000,
          eta: 0,
          status: 'Upload complete!',
          uploadId: upload_id,
        });
      }

      return result;
    } catch (error) {
      if (onError && error instanceof Error) {
        onError(error);
      }
      throw error;
    } finally {
      if (uploadId) this.activeUploads.delete(uploadId);
      dispose();
    }
  }

  /**
   * Upload chunks in parallel with queue management.
   * Each chunk gets bounded retries (_uploadChunkWithRetry); a chunk that
   * still fails ends the upload and stops the other workers' requests,
   * rather than being re-queued forever.
   */
  private async _uploadChunked(context: UploadContext, concurrency: number): Promise<void> {
    const { totalChunks } = context;
    const chunkQueue = Array.from({ length: totalChunks }, (_, i) => i);
    const userSignal = context.abortController.signal;
    const { controller, dispose } = linkedAbortController(userSignal);
    const signal = controller.signal;
    let firstError: unknown = null;

    const worker = async (): Promise<void> => {
      while (chunkQueue.length > 0 && !signal.aborted) {
        const chunkIndex = chunkQueue.shift();
        if (chunkIndex === undefined) break;

        try {
          await this._uploadChunkWithRetry(context, chunkIndex, signal);
        } catch (error) {
          if (firstError === null) firstError = error;
          controller.abort();
          return;
        }

        context.uploadedChunks.add(chunkIndex);
        if (context.onChunkComplete) {
          context.onChunkComplete(chunkIndex, context.uploadedChunks.size, context.totalChunks);
        }
        this._updateProgress(context);
      }
    };

    const workerCount = Math.max(1, Math.min(concurrency, totalChunks));
    try {
      await Promise.all(Array.from({ length: workerCount }, worker));
    } finally {
      dispose();
    }

    // firstError is set before the stop, so it is the failure that ended the
    // upload, never a sibling's AbortError from our own stop.
    if (userSignal.aborted) {
      throw new DOMException('Upload cancelled', 'AbortError');
    }
    if (firstError !== null) throw firstError;

    // Verify all chunks uploaded
    if (context.uploadedChunks.size !== totalChunks) {
      throw new Error(
        `Upload incomplete: ${context.uploadedChunks.size}/${totalChunks} chunks uploaded`
      );
    }
  }

  /**
   * Encrypt and upload a single chunk with bounded exponential-backoff retry.
   * Only transient failures (network, 408/425/429/5xx) are retried.
   */
  private async _uploadChunkWithRetry(
    context: UploadContext,
    chunkIndex: number,
    signal: AbortSignal
  ): Promise<ChunkUploadResponse> {
    const { file, chunkSize, uploadId, fileId, fileKey } = context;

    // Calculate chunk boundaries
    const start = chunkIndex * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const chunkBlob = file.slice(start, end);

    // Encrypt once; retries resend the same ciphertext.
    const chunkBytes = new Uint8Array(await chunkBlob.arrayBuffer());

    // Encrypt chunk with V2 encryption (HKDF + AAD)
    // V2 returns single Uint8Array: VERSION + IV + ciphertext + tag
    // Use fileId (not uploadId) for AAD binding - this matches what's used during decryption
    const encryptedChunk = zkEncryptionService.encryptFileChunkV2(
      chunkBytes,
      fileKey,
      fileId, // Use fileId for AAD binding (matches decryption)
      chunkIndex
    );
    const finalChunkData = new Blob([encryptedChunk as BlobPart]);

    console.log(
      `[ZK Upload] Encrypted chunk ${chunkIndex} (V2): ${chunkBytes.length} → ${encryptedChunk.length} bytes`
    );

    for (let attempt = 0; ; attempt++) {
      const formData = new FormData();
      formData.append('chunk', finalChunkData);
      formData.append('chunk_index', chunkIndex.toString());

      try {
        // apiFetch: a 401 (JWT expired mid-upload) raises the session-expired prompt.
        const response = await apiFetch(`${API_BASE_URL}/api/v1/zk/upload/chunk/${uploadId}`, {
          method: 'POST',
          credentials: 'include',
          body: formData,
          signal,
        });

        if (!response.ok) {
          throw new HttpStatusError(response.status, response.statusText);
        }

        const result = (await response.json()) as ChunkUploadResponse;

        // Track bytes uploaded
        context.bytesUploaded += end - start;

        return result;
      } catch (error) {
        if (isAbortError(error)) throw error;

        if (isRetryableTransferError(error) && attempt < this.maxRetries) {
          const delay = this.retryDelay * Math.pow(2, attempt);
          console.log(
            `Retrying chunk ${chunkIndex} after ${delay}ms (attempt ${attempt + 1}/${
              this.maxRetries
            })`
          );
          await abortableSleep(delay, signal);
          continue;
        }

        console.error(`Failed to upload chunk ${chunkIndex}:`, error);
        throw error;
      }
    }
  }

  /**
   * Complete the ZK upload
   */
  private async _completeUpload(
    uploadId: string,
    totalChunks: number,
    signal?: AbortSignal
  ): Promise<UploadCompleteResponse> {
    const body = { total_chunks: totalChunks };

    const response = await apiFetch(`${API_BASE_URL}/api/v1/zk/upload/complete/${uploadId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      const error = (await response.json()) as { detail?: string };
      throw new Error(error.detail || 'Failed to complete upload');
    }

    return response.json() as Promise<UploadCompleteResponse>;
  }

  /**
   * Update progress callback with chunk status
   */
  private _updateProgress(context: UploadContext): void {
    if (!context.onProgress) return;

    const { bytesUploaded, file, startTime, uploadedChunks, totalChunks, uploadId } = context;
    // Scale progress: 10% for init, 10-95% for chunks, 95-100% for finalize
    const chunkProgress = 10 + ((bytesUploaded / file.size) * 85);
    const elapsed = (Date.now() - startTime) / 1000; // seconds
    const speed = elapsed > 0 ? bytesUploaded / elapsed : 0; // bytes per second

    (context.onProgress as (data: ZKUploadProgressData) => void)({
      progress: Math.min(chunkProgress, 95),
      bytesUploaded,
      totalBytes: file.size,
      speed,
      elapsed,
      eta: speed > 0 ? (file.size - bytesUploaded) / speed : 0,
      status: `Uploading chunk ${uploadedChunks.size}/${totalChunks}...`,
      uploadId,
      chunk: uploadedChunks.size,
      totalChunks,
    });
  }

  /**
   * Cancel an active upload
   */
  cancelUpload(uploadId: string): boolean {
    const context = this.activeUploads.get(uploadId);
    if (!context) return false;
    // Stops queued chunks, in-flight requests and retry back-off; uploadFile
    // then rejects with an AbortError.
    context.abortController.abort();
    this.activeUploads.delete(uploadId);
    return true;
  }

  /**
   * Get upload status
   */
  getUploadStatus(uploadId: string): UploadContext | undefined {
    return this.activeUploads.get(uploadId);
  }

  /**
   * Format bytes to human readable
   */
  static formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  /**
   * Format speed to human readable
   */
  static formatSpeed(bytesPerSecond: number): string {
    return this.formatBytes(bytesPerSecond) + '/s';
  }
}

// Export singleton instance
const zkUploadService = new ZKUploadService();
export { zkUploadService, ZKUploadService };
export default zkUploadService;
