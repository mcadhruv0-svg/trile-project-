import express, { Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import crypto from 'crypto';
import { config } from '../config';
import { db, isValidEntityId } from '../db/database';
import { isQStashDispatchEnabled, jobQueueService } from '../queue/jobQueueService';
import { documentProcessor } from '../queue/documentProcessor';
import { storageService } from '../services/storageService';
import { vectorStore } from '../services/vectorStore';
import { DocumentRecord } from '../db/models';
import { AuthenticatedRequest, requireAuth } from '../middleware/authMiddleware';

export const documentsRouter = express.Router();

// Short-lived token download route for local in-memory mode
documentsRouter.get('/local-download', (req: Request, res: Response) => {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (!token) {
    return res.status(400).json({ error: 'Download token is required.' });
  }
  const file = storageService.resolveLocalDownloadToken(token);
  if (!file) {
    return res.status(404).json({ error: 'Download link expired or file not found.' });
  }
  res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${file.fileName.replace(/"/g, '_')}"`);
  return res.send(file.buffer);
});

documentsRouter.use(requireAuth);

// Memory storage for direct streaming to private Supabase Storage
const fileFilter = (_req: Request, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  const ext = path.extname(file.originalname).toLowerCase();
  const isExtensionValid = config.ALLOWED_EXTENSIONS.includes(ext);
  const isMimeValid =
    !file.mimetype ||
    file.mimetype === 'application/octet-stream' ||
    file.mimetype === 'binary/octet-stream' ||
    config.ALLOWED_MIME_TYPES.includes(file.mimetype) ||
    file.mimetype === 'application/pdf' ||
    file.mimetype.includes('pdf') ||
    file.mimetype.startsWith('text/') ||
    file.mimetype.startsWith('image/') ||
    file.mimetype === 'application/msword' ||
    file.mimetype.includes('wordprocessingml');

  if (!isExtensionValid || !isMimeValid) {
    return cb(
      new Error(
        `Unsupported document type. Supported formats: PDF, Word Documents (.doc, .docx), Images (PNG, JPG, WEBP), and Text files (${config.ALLOWED_EXTENSIONS.join(', ')}).`
      )
    );
  }

  cb(null, true);
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.MAX_FILE_SIZE_BYTES },
  fileFilter,
});

/**
 * POST /api/documents/upload
 * Validates file type/size, prevents duplicates by SHA-256 hash, uploads to private Supabase Storage,
 * records document + processing job atomically in PostgreSQL, and dispatches reliable processing.
 */
documentsRouter.post('/upload', (req: AuthenticatedRequest, res: Response) => {
  upload.single('file')(req, res, async (err: any) => {
    if (err) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'File exceeds the 25 MB limit.'
          : err.message || 'File upload failed validation.';
      return res.status(400).json({ error: msg });
    }

    const file = req.file;
    let uploadedStoragePath: string | null = null;
    let persistedInDb = false;

    try {
      const userId = req.user!.id;
      if (!file || !file.buffer || file.buffer.length === 0) {
        return res.status(400).json({ error: 'No document file provided for upload.' });
      }

      const rawNotebookId = typeof req.body.notebookId === 'string' ? req.body.notebookId.trim() : '';
      if (!isValidEntityId(rawNotebookId)) {
        return res.status(400).json({ error: 'A valid notebookId is required for document upload.' });
      }

      const notebook = await db.getNotebook(rawNotebookId, userId);
      if (!notebook) {
        return res.status(404).json({ error: 'Selected notebook not found for your account.' });
      }

      const fileHash = crypto.createHash('sha256').update(file.buffer).digest('hex');
      const defaultProvider = jobQueueService.getDefaultProvider();
      const isLocalRunner = !isQStashDispatchEnabled() && !process.env.VERCEL;

      const respondForExistingDocument = async (existing: DocumentRecord) => {
        if (existing.status === 'FAILED') {
          const forceLocalRecover = isLocalRunner && !documentProcessor.isRunningLocally(existing.id);
          const retryJob = await db.createOrResetRetryJob(
            existing,
            defaultProvider,
            config.JOB_LEASE_TIMEOUT_MS,
            forceLocalRecover
          );
          const dispatch = await jobQueueService.dispatchDocumentJob(existing, retryJob.id);
          const refreshed = (await db.getDocument(existing.id, userId)) || existing;
          return res.status(dispatch.completedSynchronously ? 200 : 202).json({
            success: true,
            documentId: refreshed.id,
            status: refreshed.status,
            message: 'Re-queued previously failed upload for processing.',
            document: refreshed,
            queueProvider: dispatch.provider,
          });
        }

        if (existing.status !== 'COMPLETED') {
          const latestJob = await db.getLatestProcessingJob(existing.id, userId);
          const leaseTimestamp = latestJob
            ? new Date(
                latestJob.lockedAt || latestJob.updatedAt || latestJob.startedAt || latestJob.createdAt || 0
              ).getTime()
            : 0;
          const isLeaseExpired =
            !latestJob ||
            (latestJob.status === 'RUNNING' &&
              Date.now() - leaseTimestamp > config.JOB_LEASE_TIMEOUT_MS);
          const isOrphanedLocal =
            isLocalRunner && !documentProcessor.isRunningLocally(existing.id);

          if (!latestJob || latestJob.status === 'FAILED' || isLeaseExpired || isOrphanedLocal) {
            const retryJob = await db.createOrResetRetryJob(
              existing,
              defaultProvider,
              config.JOB_LEASE_TIMEOUT_MS,
              isOrphanedLocal
            );
            const dispatch = await jobQueueService.dispatchDocumentJob(existing, retryJob.id);
            const refreshed = (await db.getDocument(existing.id, userId)) || existing;
            return res.status(dispatch.completedSynchronously ? 200 : 202).json({
              success: true,
              documentId: refreshed.id,
              status: refreshed.status,
              message: 'Recovered stalled document upload and resumed background processing.',
              document: refreshed,
              queueProvider: dispatch.provider,
            });
          }

          return res.status(202).json({
            success: true,
            documentId: existing.id,
            status: existing.status,
            message: 'Document upload is already processing in this notebook. Resuming progress tracking.',
            document: existing,
          });
        }

        return res.status(409).json({
          error: `"${existing.originalFileName}" is already uploaded in this notebook.`,
          code: 'DUPLICATE_DOCUMENT',
          existingDocumentId: existing.id,
        });
      };

      // Duplicate document check per (user, notebook, fileHash)
      const duplicate = await db.findDuplicateDocument(userId, rawNotebookId, fileHash);
      if (duplicate) {
        return await respondForExistingDocument(duplicate);
      }

      const documentId = `doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const jobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      // Upload original file to private Supabase Storage
      const stored = await storageService.uploadBuffer({
        userId,
        notebookId: rawNotebookId,
        documentId,
        originalFileName: file.originalname,
        mimeType: file.mimetype,
        buffer: file.buffer,
      });
      uploadedStoragePath = stored.storagePath;

      const newDoc: DocumentRecord = {
        id: documentId,
        userId,
        notebookId: rawNotebookId,
        originalFileName: file.originalname,
        storageFileName: stored.storageFileName,
        storagePath: stored.storagePath,
        mimeType: file.mimetype || 'application/pdf',
        fileSize: file.size,
        fileHash,
        uploadDate: new Date().toISOString(),
        status: 'UPLOADED',
        currentStage: 'Document uploaded to private storage',
        progress: 20,
        message: 'Upload complete. Queuing document processing job...',
        processedPages: 0,
        totalPages: 1,
        chunkCount: 0,
        error: null,
      };

      try {
        await db.createDocumentWithJob(newDoc, {
          id: jobId,
          provider: defaultProvider,
        });
        persistedInDb = true;
      } catch (insertErr: any) {
        const isUniqueHashViolation =
          insertErr?.code === '23505' ||
          insertErr?.constraint === 'idx_documents_unique_file_hash' ||
          String(insertErr?.message || '').includes('idx_documents_unique_file_hash');

        if (isUniqueHashViolation) {
          if (uploadedStoragePath) {
            await storageService.deleteObject(uploadedStoragePath).catch(() => {});
            uploadedStoragePath = null;
          }
          const racedExisting = await db.findDuplicateDocument(userId, rawNotebookId, fileHash);
          if (racedExisting) {
            return await respondForExistingDocument(racedExisting);
          }
          return res.status(409).json({
            error: `"${file.originalname}" is already uploaded in this notebook.`,
            code: 'DUPLICATE_DOCUMENT',
          });
        }
        throw insertErr;
      }

      await db.addActivity({
        id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        userId,
        type: 'document',
        title: `Uploaded ${file.originalname}`,
        subtitle: `Stored in private bucket & queued for indexing`,
        timestamp: 'Just now',
        notebookTitle: notebook.title,
      });

      const dispatch = await jobQueueService.dispatchDocumentJob(newDoc, jobId);
      const latestDoc = (await db.getDocument(documentId, userId)) || newDoc;

      return res.status(dispatch.completedSynchronously ? 200 : 202).json({
        success: true,
        documentId,
        status: latestDoc.status,
        message:
          latestDoc.status === 'COMPLETED'
            ? 'Document uploaded and indexed successfully.'
            : 'Document uploaded successfully. Background processing job started.',
        document: latestDoc,
        queueProvider: dispatch.provider,
      });
    } catch (routeErr: any) {
      if (uploadedStoragePath && !persistedInDb) {
        await storageService.deleteObject(uploadedStoragePath).catch(() => {});
      }
      console.error('Upload route error:', routeErr);
      return res.status(500).json({
        error: routeErr?.message || 'Failed to process document upload.',
      });
    }
  });
});

/**
 * GET /api/documents
 * Lists documents scoped strictly to authenticated user
 */
documentsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const notebookId = typeof req.query.notebookId === 'string' ? req.query.notebookId : undefined;
    const docs = await db.getAllDocuments(userId, notebookId);
    return res.json({ documents: docs, total: docs.length });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to list documents.' });
  }
});

/**
 * GET /api/documents/:id/status
 * Exposes document processing status, job attempts, and metrics scoped to owner
 */
documentsRouter.get('/:id/status', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params;
    const doc = await db.getDocument(id, userId);

    if (!doc) {
      return res.status(404).json({ error: `Document with ID "${id}" not found.` });
    }

    const job = await db.getLatestProcessingJob(id, userId);

    return res.json({
      document_id: doc.id,
      status: doc.status,
      progress: doc.progress,
      current_stage: doc.currentStage,
      message: doc.message,
      processed_pages: doc.processedPages,
      total_pages: doc.totalPages,
      chunk_count: doc.chunkCount,
      metrics: doc.metrics || null,
      error: doc.error,
      job: job
        ? {
            id: job.id,
            status: job.status,
            provider: job.provider,
            attempts: job.attempts,
            lastError: job.lastError,
            lockedAt: job.lockedAt || null,
            updatedAt: job.updatedAt || null,
            isActiveLocally: documentProcessor.isRunningLocally(id),
          }
        : null,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to read document status.' });
  }
});

/**
 * GET /api/documents/:id/download-url
 * Returns a short-lived signed URL (60 seconds) for private Supabase Storage download.
 */
documentsRouter.get('/:id/download-url', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params;
    const doc = await db.getDocument(id, userId);

    if (!doc) {
      return res.status(404).json({ error: `Document with ID "${id}" not found.` });
    }

    const signedUrl = await storageService.createSignedDownloadUrl(doc.storagePath, 60);
    return res.json({
      url: signedUrl,
      expiresInSeconds: 60,
      fileName: doc.originalFileName,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err?.message || 'Unable to generate secure download link.',
    });
  }
});

/**
 * GET /api/documents/:id
 * Detailed document metadata
 */
documentsRouter.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params;
    const doc = await db.getDocument(id, userId);

    if (!doc) {
      return res.status(404).json({ error: `Document with ID "${id}" not found.` });
    }

    return res.json({ document: doc });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to fetch document.' });
  }
});

/**
 * GET /api/documents/:id/chunks
 * Inspect chunks generated for this document
 */
documentsRouter.get('/:id/chunks', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params;
    const doc = await db.getDocument(id, userId);

    if (!doc) {
      return res.status(404).json({ error: `Document with ID "${id}" not found.` });
    }

    const chunks = await db.getDocumentChunks(id, userId);
    return res.json({
      documentId: id,
      totalChunks: chunks.length,
      chunks,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to fetch document chunks.' });
  }
});

/**
 * POST /api/documents/:id/retry
 * Retry processing for a failed or stalled document using persistent job queue
 */
documentsRouter.post('/:id/retry', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params;
    const doc = await db.getDocument(id, userId);

    if (!doc) {
      return res.status(404).json({ error: `Document with ID "${id}" not found.` });
    }

    const defaultProvider = jobQueueService.getDefaultProvider();
    const forceLocalRecover =
      !isQStashDispatchEnabled() &&
      !process.env.VERCEL &&
      !documentProcessor.isRunningLocally(id);

    const job = await db.createOrResetRetryJob(
      doc,
      defaultProvider,
      config.JOB_LEASE_TIMEOUT_MS,
      forceLocalRecover
    );
    const dispatch = await jobQueueService.dispatchDocumentJob(doc, job.id);

    return res.json({
      success: true,
      message: `Retry initiated for document "${doc.originalFileName}".`,
      documentId: id,
      jobId: job.id,
      queueProvider: dispatch.provider,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to retry document processing.' });
  }
});

/**
 * DELETE /api/documents/notebooks/:notebookId
 * Removes all documents, database records, storage objects, and vector embeddings for an owned notebook.
 */
documentsRouter.delete('/notebooks/:notebookId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { notebookId } = req.params;

    if (!isValidEntityId(notebookId)) {
      return res.status(400).json({ error: 'Valid notebookId is required.' });
    }

    const docs = await db.getAllDocuments(userId, notebookId);
    let totalVectors = 0;

    for (const doc of docs) {
      totalVectors += await vectorStore.deleteByDocumentId(doc.id, userId);
      const del = await db.deleteDocument(doc.id, userId);
      if (del.storagePath) {
        await storageService.deleteOcrCheckpoint(del.storagePath);
        await storageService.deleteObject(del.storagePath);
      }
    }
    await db.clearChatSummary(notebookId, userId);

    return res.json({
      success: true,
      message: `Removed ${docs.length} documents and ${totalVectors} vector chunks for notebook "${notebookId}".`,
      deletedDocumentsCount: docs.length,
      deletedVectors: totalVectors,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to remove notebook documents.' });
  }
});

/**
 * DELETE /api/documents/:id
 * Removes private storage file, database record (cascading chunks/vectors/summaries), scoped to owner.
 */
documentsRouter.delete('/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params;
    const doc = await db.getDocument(id, userId);

    if (!doc) {
      return res.status(404).json({ error: `Document with ID "${id}" not found.` });
    }

    const deletedVectors = await vectorStore.deleteByDocumentId(id, userId);
    const deleted = await db.deleteDocument(id, userId);
    if (deleted.storagePath) {
      await storageService.deleteOcrCheckpoint(deleted.storagePath);
      await storageService.deleteObject(deleted.storagePath);
    }

    return res.json({
      success: true,
      message: `Document "${doc.originalFileName}" and its ${deletedVectors} vector chunks were permanently removed.`,
      deletedVectors,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to delete document.' });
  }
});

/**
 * POST /api/documents/clear-all
 * Clears ONLY the authenticated user's notebooks, documents, vectors, storage files, and exams.
 */
documentsRouter.post('/clear-all', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const storagePaths = await db.clearAllUserData(userId);
    for (const sp of storagePaths) {
      await storageService.deleteOcrCheckpoint(sp);
      await storageService.deleteObject(sp);
    }

    return res.json({
      success: true,
      message: 'All your documents, notebooks, vector indices, and exam records have been cleared.',
    });
  } catch (err: any) {
    return res.status(500).json({
      error: `Failed to clear data: ${err?.message || err}`,
    });
  }
});
