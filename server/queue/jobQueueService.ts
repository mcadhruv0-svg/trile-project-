import { Client, Receiver } from '@upstash/qstash';
import { config } from '../config';
import { db } from '../db/database';
import { DocumentRecord } from '../db/models';
import { documentProcessor } from './documentProcessor';

export interface QueueDispatchResult {
  provider: 'qstash' | 'inline' | 'local';
  completedSynchronously: boolean;
  qstashMessageId?: string;
}

export function isQStashDispatchEnabled(): boolean {
  const url = config.APP_URL;
  return Boolean(
    config.QSTASH_TOKEN &&
      url &&
      url.startsWith('https://') &&
      !url.includes('localhost') &&
      !url.includes('127.0.0.1')
  );
}

export function getQStashReceiver(): Receiver | null {
  if (!config.QSTASH_CURRENT_SIGNING_KEY) return null;
  return new Receiver({
    currentSigningKey: config.QSTASH_CURRENT_SIGNING_KEY,
    nextSigningKey: config.QSTASH_NEXT_SIGNING_KEY || config.QSTASH_CURRENT_SIGNING_KEY,
  });
}

export class JobQueueService {
  getDefaultProvider(): 'qstash' | 'inline' | 'local' {
    if (isQStashDispatchEnabled()) return 'qstash';
    if (config.IS_VERCEL) return 'inline';
    return 'local';
  }

  /**
   * Recovers any local/inline ingestion jobs that were left in QUEUED/RUNNING state
   * when the local Node process restarted or crashed.
   */
  async recoverInterruptedLocalJobs(): Promise<number> {
    if (config.IS_VERCEL || isQStashDispatchEnabled()) {
      return 0;
    }

    const recovered = await db.recoverStaleLocalJobsOnStartup();
    if (recovered.length === 0) {
      return 0;
    }

    console.log(`[JobQueueService] Recovering ${recovered.length} interrupted local ingestion job(s) on startup...`);
    for (const item of recovered) {
      if (!documentProcessor.isRunningLocally(item.document.id)) {
        await this.dispatchDocumentJob(item.document, item.job.id).catch((err) => {
          console.error(`[JobQueueService] Failed to re-dispatch recovered job ${item.job.id}:`, err);
        });
      }
    }
    return recovered.length;
  }

  private async publishQStashJob(
    doc: DocumentRecord,
    jobId: string,
    isContinuation: boolean = false
  ): Promise<string | undefined> {
    const client = new Client({ token: config.QSTASH_TOKEN });
    const callbackUrl = `${config.APP_URL.replace(/\/$/, '')}/api/jobs/process-document`;

    const published = await client.publishJSON({
      url: callbackUrl,
      body: {
        documentId: doc.id,
        jobId,
        userId: doc.userId,
        notebookId: doc.notebookId,
        continuation: isContinuation,
      },
      retries: 3,
      ...(isContinuation ? { delay: 1 } : {}),
    });

    const msgId = (published as any)?.messageId;
    await db.updateJobProviderRef(jobId, 'qstash', msgId);
    return msgId;
  }

  /**
   * Publishes the next resumable batch continuation webhook via Upstash QStash.
   */
  async dispatchContinuationJob(doc: DocumentRecord, jobId: string): Promise<string | undefined> {
    if (!isQStashDispatchEnabled()) {
      throw new Error(
        'Multi-batch serverless OCR requires Upstash QStash configuration (QSTASH_TOKEN, QSTASH_CURRENT_SIGNING_KEY, QSTASH_NEXT_SIGNING_KEY, and HTTPS APP_URL).'
      );
    }
    return this.publishQStashJob(doc, jobId, true);
  }

  /**
   * Dispatches a document ingestion job reliably:
   * 1. On Vercel/Production with Upstash QStash configured -> publishes signed webhook job to QStash (3 retries).
   * 2. On Vercel without QStash -> rejects oversized files (> 4 MB) clearly, or processes small text documents inline.
   * 3. On persistent local Node server without QStash -> executes managed async job tracked in `processing_jobs`.
   */
  async dispatchDocumentJob(doc: DocumentRecord, jobId: string): Promise<QueueDispatchResult> {
    if (isQStashDispatchEnabled()) {
      try {
        const msgId = await this.publishQStashJob(doc, jobId, false);
        return {
          provider: 'qstash',
          completedSynchronously: false,
          qstashMessageId: msgId,
        };
      } catch (err: any) {
        const errMsg = `Failed to enqueue background processing job: ${err?.message || 'Queue dispatch error'}`;
        await db.failProcessingJob(jobId, errMsg).catch(() => {});
        await db
          .updateDocument(doc.id, {
            status: 'FAILED',
            currentStage: 'Queue Dispatch Failed',
            message: 'Could not enqueue document for background processing.',
            error: errMsg,
          })
          .catch(() => {});
        throw err;
      }
    }

    if (config.IS_VERCEL) {
      if (doc.fileSize > 4 * 1024 * 1024) {
        const qstashErrMsg =
          'Documents larger than 4 MB in Vercel production require Upstash QStash background queue configuration (QSTASH_TOKEN, QSTASH_CURRENT_SIGNING_KEY, APP_URL).';
        await db.failProcessingJob(jobId, qstashErrMsg).catch(() => {});
        await db
          .updateDocument(doc.id, {
            status: 'FAILED',
            currentStage: 'Background Queue Required',
            message: 'QStash environment variables are required on Vercel for large documents.',
            error: qstashErrMsg,
          })
          .catch(() => {});
        throw new Error(qstashErrMsg);
      }

      await db.updateJobProviderRef(jobId, 'inline');
      await documentProcessor.processDocument(doc.id);
      return {
        provider: 'inline',
        completedSynchronously: true,
      };
    }

    // Local persistent Node process (non-serverless)
    await db.updateJobProviderRef(jobId, 'local');
    setImmediate(() => {
      documentProcessor.processDocument(doc.id).catch((err) => {
        console.error(`[JobQueueService] Local background job failed for ${doc.id}:`, err);
      });
    });

    return {
      provider: 'local',
      completedSynchronously: false,
    };
  }
}

export const jobQueueService = new JobQueueService();
