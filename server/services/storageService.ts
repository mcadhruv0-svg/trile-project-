import crypto from 'crypto';
import path from 'path';
import { config } from '../config';
import { getSupabaseAdmin, isLocalInMemoryMode } from '../db/supabaseClient';

export interface StoredFileResult {
  storagePath: string;
  storageFileName: string;
}

export class StorageService {
  private readonly bucket = config.SUPABASE_STORAGE_BUCKET || 'studyai-documents';
  private localFiles = new Map<string, { buffer: Buffer; mimeType: string; fileName: string }>();
  private localCheckpoints = new Map<string, string>();
  private localDownloadTokens = new Map<string, { storagePath: string; expiresAt: number }>();

  sanitizeFileName(originalFileName: string): string {
    const ext = path.extname(originalFileName).toLowerCase() || '.pdf';
    const base = path.basename(originalFileName, ext).replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 80);
    return `${base || 'document'}${ext}`;
  }

  validateFileMeta(fileName: string, mimeType: string, sizeBytes: number): void {
    const ext = path.extname(fileName).toLowerCase();
    const isExtensionValid = config.ALLOWED_EXTENSIONS.includes(ext);
    const isMimeValid =
      !mimeType ||
      mimeType === 'application/octet-stream' ||
      mimeType === 'binary/octet-stream' ||
      config.ALLOWED_MIME_TYPES.includes(mimeType) ||
      mimeType === 'application/pdf' ||
      mimeType.includes('pdf') ||
      mimeType.startsWith('text/') ||
      mimeType.startsWith('image/') ||
      mimeType === 'application/msword' ||
      mimeType.includes('wordprocessingml');

    if (!isExtensionValid || !isMimeValid) {
      throw new Error(
        `Unsupported document type. Supported formats: ${config.ALLOWED_EXTENSIONS.join(', ')}.`
      );
    }

    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      throw new Error('Uploaded file is empty.');
    }

    if (sizeBytes > config.MAX_FILE_SIZE_BYTES) {
      throw new Error('File size exceeds the 25 MB limit.');
    }
  }

  getBucketName(): string {
    return this.bucket;
  }

  buildStoragePath(params: {
    userId: string;
    notebookId: string;
    documentId: string;
    originalFileName: string;
  }): StoredFileResult {
    const safeFileName = `${params.documentId}_${this.sanitizeFileName(params.originalFileName)}`;
    const storagePath = `${params.userId}/${params.notebookId}/${params.documentId}/${safeFileName}`;
    return { storagePath, storageFileName: safeFileName };
  }

  async createSignedUploadUrl(params: {
    userId: string;
    notebookId: string;
    documentId: string;
    originalFileName: string;
    mimeType: string;
    fileSize: number;
  }): Promise<{
    bucket: string;
    storagePath: string;
    storageFileName: string;
    signedUrl: string;
    token: string;
  }> {
    this.validateFileMeta(params.originalFileName, params.mimeType, params.fileSize);
    const { storagePath, storageFileName } = this.buildStoragePath(params);

    if (isLocalInMemoryMode()) {
      throw new Error('Direct signed upload URLs are only available when Supabase Storage is configured.');
    }

    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.storage
      .from(this.bucket)
      .createSignedUploadUrl(storagePath, { upsert: true });

    if (error || !data?.signedUrl || !data?.token) {
      throw new Error(`Failed to generate signed upload URL: ${error?.message || 'Unknown storage error'}`);
    }

    return {
      bucket: this.bucket,
      storagePath: data.path || storagePath,
      storageFileName,
      signedUrl: data.signedUrl,
      token: data.token,
    };
  }

  async verifyObjectExists(storagePath: string): Promise<{ exists: boolean; size?: number }> {
    if (!storagePath || storagePath.startsWith('legacy/')) {
      return { exists: false };
    }
    if (isLocalInMemoryMode()) {
      const entry = this.localFiles.get(storagePath);
      return entry ? { exists: true, size: entry.buffer.length } : { exists: false };
    }
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.storage.from(this.bucket).info(storagePath);
    if (error || !data) {
      return { exists: false };
    }
    return {
      exists: true,
      size: typeof data.size === 'number' ? data.size : undefined,
    };
  }

  async uploadBuffer(params: {
    userId: string;
    notebookId: string;
    documentId: string;
    originalFileName: string;
    mimeType: string;
    buffer: Buffer;
  }): Promise<StoredFileResult> {
    const { userId, notebookId, documentId, originalFileName, mimeType, buffer } = params;
    this.validateFileMeta(originalFileName, mimeType, buffer.length);

    const { storagePath, storageFileName } = this.buildStoragePath({
      userId,
      notebookId,
      documentId,
      originalFileName,
    });

    if (isLocalInMemoryMode()) {
      this.localFiles.set(storagePath, {
        buffer: Buffer.from(buffer),
        mimeType: mimeType || 'application/octet-stream',
        fileName: originalFileName,
      });
      return { storagePath, storageFileName };
    }

    const supabase = getSupabaseAdmin();
    const { error } = await supabase.storage.from(this.bucket).upload(storagePath, buffer, {
      contentType: mimeType || 'application/octet-stream',
      upsert: false,
    });

    if (error) {
      throw new Error(`Failed to store document in private storage: ${error.message}`);
    }

    return {
      storagePath,
      storageFileName,
    };
  }

  async downloadBuffer(storagePath: string): Promise<Buffer> {
    if (!storagePath || storagePath.startsWith('legacy/')) {
      throw new Error('Original source binary is not stored in Supabase Storage for this migrated record.');
    }

    if (isLocalInMemoryMode()) {
      const entry = this.localFiles.get(storagePath);
      if (!entry) {
        throw new Error('Document binary not found in local in-memory storage.');
      }
      return Buffer.from(entry.buffer);
    }

    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.storage.from(this.bucket).download(storagePath);

    if (error || !data) {
      throw new Error(`Failed to download document from private storage: ${error?.message || 'File not found'}`);
    }

    const arrayBuffer = await data.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  async createSignedDownloadUrl(storagePath: string, expiresInSeconds: number = 60): Promise<string> {
    if (!storagePath || storagePath.startsWith('legacy/')) {
      throw new Error('No downloadable file exists in cloud storage for this legacy metadata record.');
    }

    const ttl = Math.max(15, Math.min(expiresInSeconds, 300));

    if (isLocalInMemoryMode()) {
      if (!this.localFiles.has(storagePath)) {
        throw new Error('Original file is unavailable in local in-memory storage.');
      }
      const token = crypto.randomBytes(24).toString('hex');
      this.localDownloadTokens.set(token, {
        storagePath,
        expiresAt: Date.now() + ttl * 1000,
      });
      return `/api/documents/local-download?token=${encodeURIComponent(token)}`;
    }

    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.storage
      .from(this.bucket)
      .createSignedUrl(storagePath, ttl, { download: true });

    if (error || !data?.signedUrl) {
      throw new Error(`Unable to generate secure download link: ${error?.message || 'Unknown error'}`);
    }

    return data.signedUrl;
  }

  resolveLocalDownloadToken(token: string): { buffer: Buffer; mimeType: string; fileName: string } | null {
    const entry = this.localDownloadTokens.get(token);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      this.localDownloadTokens.delete(token);
      return null;
    }
    const file = this.localFiles.get(entry.storagePath);
    if (!file) return null;
    return file;
  }

  async deleteObject(storagePath: string): Promise<void> {
    if (!storagePath || storagePath.startsWith('legacy/')) return;
    if (isLocalInMemoryMode()) {
      this.localFiles.delete(storagePath);
      return;
    }
    const supabase = getSupabaseAdmin();
    const { error } = await supabase.storage.from(this.bucket).remove([storagePath]);
    if (error) {
      console.warn(`[StorageService] Failed removing storage object ${storagePath}:`, error.message);
    }
  }

  getOcrCheckpointPath(documentStoragePath: string): string {
    const dir = path.posix.dirname(documentStoragePath);
    return `${dir}/ocr_checkpoint.txt`;
  }

  async saveOcrCheckpoint(documentStoragePath: string, payload: { fileHash?: string; pages: Record<string, string> }): Promise<void> {
    if (!documentStoragePath || documentStoragePath.startsWith('legacy/')) return;
    const cpPath = this.getOcrCheckpointPath(documentStoragePath);
    if (isLocalInMemoryMode()) {
      this.localCheckpoints.set(cpPath, JSON.stringify(payload));
      return;
    }
    const supabase = getSupabaseAdmin();
    const buf = Buffer.from(JSON.stringify(payload), 'utf-8');
    const { error } = await supabase.storage.from(this.bucket).upload(cpPath, buf, {
      contentType: 'text/plain',
      upsert: true,
    });
    if (error) {
      console.warn(`[StorageService] Non-fatal checkpoint save warning:`, error.message);
    }
  }

  async loadOcrCheckpoint(documentStoragePath: string, expectedFileHash?: string): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    if (!documentStoragePath || documentStoragePath.startsWith('legacy/')) return result;
    const cpPath = this.getOcrCheckpointPath(documentStoragePath);
    try {
      let text: string;
      if (isLocalInMemoryMode()) {
        const stored = this.localCheckpoints.get(cpPath);
        if (!stored) return result;
        text = stored;
      } else {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.storage.from(this.bucket).download(cpPath);
        if (error || !data) return result;
        text = await data.text();
      }
      const parsed = JSON.parse(text);
      if (expectedFileHash && parsed?.fileHash && parsed.fileHash !== expectedFileHash) {
        return result;
      }
      if (parsed?.pages && typeof parsed.pages === 'object') {
        for (const [k, v] of Object.entries(parsed.pages)) {
          const pNum = parseInt(k, 10);
          if (!isNaN(pNum) && pNum > 0 && typeof v === 'string') {
            result.set(pNum, v);
          }
        }
      }
    } catch {
      // Ignore missing or unreadable checkpoint
    }
    return result;
  }

  async deleteOcrCheckpoint(documentStoragePath: string): Promise<void> {
    if (!documentStoragePath || documentStoragePath.startsWith('legacy/')) return;
    if (isLocalInMemoryMode()) {
      this.localCheckpoints.delete(this.getOcrCheckpointPath(documentStoragePath));
      return;
    }
    await this.deleteObject(this.getOcrCheckpointPath(documentStoragePath)).catch(() => {});
  }
}

export const storageService = new StorageService();
