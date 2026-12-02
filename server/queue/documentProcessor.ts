import { config } from '../config';
import { db } from '../db/database';
import { DocumentMetrics } from '../db/models';
import { storageService } from '../services/storageService';
import { pdfExtractor } from '../services/pdfExtractor';
import { textCleaner } from '../services/textCleaner';
import { structureDetector } from '../services/structureDetector';
import { chunker } from '../services/chunker';
import { chunkValidator } from '../services/chunkValidator';
import { embeddingService } from '../services/embeddingService';
import { vectorStore } from '../services/vectorStore';
import { isQStashDispatchEnabled, jobQueueService } from './jobQueueService';

export class DocumentProcessor {
  private activeDocumentIds = new Set<string>();

  isRunningLocally(documentId: string): boolean {
    return this.activeDocumentIds.has(documentId);
  }

  /**
   * Persistent, idempotent document ingestion pipeline.
   * Atomically claims a QUEUED/FAILED job in `processing_jobs`, downloads the file from
   * private Supabase Storage, extracts & chunks pages, generates 128-dim embeddings,
   * and atomically upserts chunks + pgvector embeddings inside a PostgreSQL transaction.
   */
  async processDocument(documentId: string): Promise<{ processed: boolean; status: string }> {
    if (this.activeDocumentIds.has(documentId)) {
      console.log(`[DocumentProcessor] Document ${documentId} is already active in this worker; skipping duplicate call.`);
      return { processed: false, status: 'RUNNING' };
    }

    const startTime = Date.now();
    this.activeDocumentIds.add(documentId);
    let claimedJobId: string | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    try {
      const doc = await db.getDocument(documentId);
      if (!doc) {
        console.error(`[DocumentProcessor] Document ${documentId} not found in database.`);
        return { processed: false, status: 'NOT_FOUND' };
      }

      const claimedJob = await db.claimProcessingJob(documentId);
      if (!claimedJob) {
        // Either another worker already claimed/is running this job, or it already completed
        console.log(`[DocumentProcessor] Job for ${documentId} already running or completed; skipping duplicate run.`);
        return { processed: false, status: doc.status };
      }
      claimedJobId = claimedJob.id;

      heartbeatTimer = setInterval(() => {
        if (claimedJobId) {
          db.heartbeatProcessingJob(claimedJobId).catch(() => {});
        }
      }, config.JOB_HEARTBEAT_INTERVAL_MS);
      if (typeof heartbeatTimer.unref === 'function') {
        heartbeatTimer.unref();
      }
      await db.updateDocument(documentId, {
        status: 'PROCESSING',
        currentStage: 'Initializing ingestion pipeline',
        progress: 25,
        message: 'Downloading document from private storage and initializing pipeline...',
        error: null,
      });

      const fileBuffer = await storageService.downloadBuffer(doc.storagePath);

      const extractStart = Date.now();
      await db.updateDocument(documentId, {
        status: 'EXTRACTING',
        currentStage: 'Page-by-page text extraction',
        progress: 35,
        message: 'Parsing document structure and extracting text per page...',
      });

      const cachedOcrPages = await storageService.loadOcrCheckpoint(doc.storagePath, doc.fileHash);
      const checkpointPagesObj: Record<string, string> = {};
      cachedOcrPages.forEach((txt, pNum) => {
        checkpointPagesObj[String(pNum)] = txt;
      });
      let dirtyCheckpointCount = 0;
      let checkpointSaveChain: Promise<void> = Promise.resolve();
      const flushOcrCheckpoint = (force: boolean) => {
        if (dirtyCheckpointCount === 0 || (!force && dirtyCheckpointCount < 1)) {
          return checkpointSaveChain;
        }
        dirtyCheckpointCount = 0;
        const snapshot = { fileHash: doc.fileHash, pages: { ...checkpointPagesObj } };
        checkpointSaveChain = checkpointSaveChain
          .then(() => storageService.saveOcrCheckpoint(doc.storagePath, snapshot))
          .catch(() => {});
        return checkpointSaveChain;
      };

      let extractionResult;
      try {
        extractionResult = await pdfExtractor.extractPagesResumable(
          fileBuffer,
          doc.originalFileName,
          async ({ processedPages, totalPages: reportedTotal, message, status, currentStage }) => {
            const ratio = reportedTotal > 0 ? Math.min(1, processedPages / reportedTotal) : 0;
            const progressPct = Math.min(58, Math.max(36, Math.round(36 + ratio * 22)));
            if (claimedJobId) {
              await db.heartbeatProcessingJob(claimedJobId).catch(() => {});
            }
            const nextStatus = status || 'OCR';
            const nextStage =
              currentStage ||
              (nextStatus === 'EXTRACTING'
                ? `Text extraction (${processedPages}/${reportedTotal} pages)`
                : `Optical Character Recognition (${processedPages}/${reportedTotal} pages)`);
            await db.updateDocument(documentId, {
              status: nextStatus,
              currentStage: nextStage,
              progress: progressPct,
              message,
              processedPages,
              totalPages: reportedTotal,
            });
          },
          {
            initialOcrPages: cachedOcrPages,
            maxOcrBatchesPerRun: config.IS_VERCEL ? config.VERCEL_MAX_OCR_BATCHES_PER_RUN : Infinity,
            onOcrBatchCompleted: async (batchMap) => {
              batchMap.forEach((txt, pNum) => {
                checkpointPagesObj[String(pNum)] = txt;
                dirtyCheckpointCount++;
              });
              await flushOcrCheckpoint(false);
            },
          }
        );
      } catch (extractErr) {
        await flushOcrCheckpoint(true);
        throw extractErr;
      }

      if (!extractionResult.completed) {
        await flushOcrCheckpoint(true);
        const ratio =
          extractionResult.totalPages > 0
            ? Math.min(1, extractionResult.processedPages / extractionResult.totalPages)
            : 0;
        const progressPct = Math.min(58, Math.max(36, Math.round(36 + ratio * 22)));

        await db.updateDocument(documentId, {
          status: 'OCR',
          currentStage: `Optical Character Recognition (${extractionResult.processedOcrPages}/${extractionResult.totalOcrPages} scanned pages)`,
          progress: progressPct,
          processedPages: extractionResult.processedPages,
          totalPages: extractionResult.totalPages,
          message: extractionResult.message,
        });

        if (!isQStashDispatchEnabled()) {
          throw new Error(
            'QSTASH_NOT_CONFIGURED: Multi-batch serverless OCR on Vercel requires Upstash QStash configuration (QSTASH_TOKEN, QSTASH_CURRENT_SIGNING_KEY, QSTASH_NEXT_SIGNING_KEY, and HTTPS APP_URL).'
          );
        }

        await db.requeueContinuationJob(claimedJobId);
        const msgId = await jobQueueService.dispatchContinuationJob(doc, claimedJobId);
        if (msgId) {
          await db.updateJobProviderRef(claimedJobId, 'qstash', msgId);
        }
        console.log(
          `[DocumentProcessor] Paused OCR checkpoint (${extractionResult.processedOcrPages}/${extractionResult.totalOcrPages} scanned pages) and queued QStash continuation for ${documentId}.`
        );
        return { processed: true, status: 'OCR_CONTINUING' };
      }

      const extractedPages = extractionResult.pages;
      const extractDuration = Date.now() - extractStart;
      const totalPages = extractedPages.length || 1;
      const ocrPages = extractedPages.filter((p) => p.extractionMethod === 'ocr' && !p.unreadable);
      const failedOcrPages = extractedPages
        .filter((p) => Boolean(p.ocrError))
        .map((p) => ({ pageNumber: p.pageNumber, error: p.ocrError! }));

      let totalExtractedChars = 0;
      extractedPages.forEach((p) => {
        totalExtractedChars += p.charCount;
      });

      if (ocrPages.length > 0 || failedOcrPages.length > 0) {
        await db.updateDocument(documentId, {
          status: 'OCR',
          currentStage: `Optical Character Recognition (${ocrPages.length} scanned pages)`,
          progress: 58,
          message:
            failedOcrPages.length > 0
              ? `Completed OCR across ${ocrPages.length} page(s); ${failedOcrPages.length} page(s) recorded page-level OCR warnings.`
              : `Completed OCR transcription across ${ocrPages.length} scanned or low-density pages.`,
          processedPages: totalPages,
          totalPages,
        });
      }

      await db.updateDocument(documentId, {
        status: 'CLEANING',
        currentStage: 'Text normalization & artifact removal',
        progress: 60,
        message: 'Removing repeated headers/footers while preserving formulas and definitions...',
        processedPages: totalPages,
        totalPages,
      });

      const cleanedResults = textCleaner.cleanPages(extractedPages);
      const cleanedPages = cleanedResults.map((page) => ({
        pageNumber: page.pageNumber,
        cleanedText: page.cleanedText,
        extractionMethod: page.extractionMethod,
        headings: structureDetector.extractPageHeadings(page.cleanedText),
      }));

      await db.updateDocument(documentId, {
        status: 'CHUNKING',
        currentStage: 'Structure-aware semantic chunking',
        progress: 72,
        message: 'Dividing content into semantic chunks (500-800 tokens) with 15% overlap...',
      });

      const rawChunks = chunker.chunkPages(
        doc.id,
        doc.userId,
        doc.notebookId,
        doc.originalFileName,
        cleanedPages
      );

      const validation = chunkValidator.validateChunks(rawChunks);
      const validChunks = validation.validChunks;

      if (validChunks.length === 0) {
        throw new Error(
          'Document processing yielded zero valid text chunks. The document may be empty or unreadable.'
        );
      }

      await db.updateDocument(documentId, {
        status: 'EMBEDDING',
        currentStage: `Generating vector embeddings (${validChunks.length} chunks)`,
        progress: 85,
        message: `Computing 128-dimensional dense semantic embeddings for ${validChunks.length} chunks...`,
        chunkCount: validChunks.length,
      });

      const chunkTexts = validChunks.map((c) => c.text);
      const vectors = await embeddingService.embedChunks(chunkTexts);

      const indexStart = Date.now();
      await db.updateDocument(documentId, {
        status: 'INDEXING',
        currentStage: 'PostgreSQL pgvector indexing',
        progress: 94,
        message: 'Storing chunks and embeddings atomically in PostgreSQL pgvector...',
      });

      // Atomic transactional save of chunks + 128-dim embeddings
      await vectorStore.upsertChunks(validChunks, vectors);
      const indexingDuration = Date.now() - indexStart;
      const totalDuration = Date.now() - startTime;

      const metrics: DocumentMetrics = {
        fileSize: doc.fileSize,
        pageCount: totalPages,
        extractionDurationMs: extractDuration,
        ocrPagesCount: ocrPages.length,
        extractedChars: totalExtractedChars,
        chunkCount: validChunks.length,
        skippedChunks: validation.skippedChunksCount,
        embeddingCount: vectors.length,
        indexingDurationMs: indexingDuration,
        totalDurationMs: totalDuration,
        ...(failedOcrPages.length > 0 ? { failedOcrPages } : {}),
      };

      await db.updateDocument(documentId, {
        status: 'COMPLETED',
        currentStage: 'Document Ingestion Complete',
        progress: 100,
        message:
          failedOcrPages.length > 0
            ? `Indexed ${validChunks.length} chunks across ${totalPages} pages (${failedOcrPages.length} page(s) unreadable via OCR: p.${failedOcrPages.map((f) => f.pageNumber).join(', ')}).`
            : `Successfully indexed ${validChunks.length} chunks across ${totalPages} pages into PostgreSQL pgvector.`,
        processedPages: totalPages,
        totalPages,
        chunkCount: validChunks.length,
        error: null,
        metrics,
      });

      await db.completeProcessingJob(claimedJobId);
      if (failedOcrPages.length === 0) {
        await storageService.deleteOcrCheckpoint(doc.storagePath).catch(() => {});
      }

      console.log(
        `[Pipeline Complete] "${doc.originalFileName}" (${documentId}): ${totalPages} pages, ${validChunks.length} chunks, ${totalDuration}ms`
      );
      return { processed: true, status: 'COMPLETED' };
    } catch (err: any) {
      const errorMessage = err?.message || 'Unknown processing error occurred while extracting document.';
      console.error(`[Pipeline Failed] Document ${documentId}:`, err);

      await db
        .updateDocument(documentId, {
          status: 'FAILED',
          currentStage: 'Processing Failed',
          message: 'Ingestion pipeline encountered an error.',
          error: errorMessage,
        })
        .catch((updateErr) => {
          console.error(`[Pipeline Failed] Could not update failed document ${documentId}:`, updateErr);
        });

      if (claimedJobId) {
        await db.failProcessingJob(claimedJobId, errorMessage).catch((jobErr) => {
          console.error(`[Pipeline Failed] Could not mark job ${claimedJobId} failed:`, jobErr);
        });
      }
      return { processed: false, status: 'FAILED' };
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      this.activeDocumentIds.delete(documentId);
    }
  }
}

export const documentProcessor = new DocumentProcessor();
