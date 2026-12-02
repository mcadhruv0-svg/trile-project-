import { PoolClient } from 'pg';
import {
  ActivityTrendPoint,
  AnalyticsOverviewStats,
  AnalyticsSummaryResponse,
  ChatMessageRecord,
  ChatSummaryRecord,
  DocumentChunk,
  DocumentMetrics,
  DocumentRecord,
  DocumentStatus,
  DocumentSummaryRecord,
  ExamResultRecord,
  GeneratedQuestionItem,
  NotebookAnalyticsItem,
  NotebookRecord,
  ProcessingJobRecord,
  QuestionBankStats,
  QuestionSetRecord,
  RecentActivityRecord,
  ScoreTrendPoint,
  TopicMasteryItem,
  UserProfileRecord,
} from './models';
import { config } from '../config';
import { formatVectorLiteral, isLocalInMemoryMode, pgQuery, withTransaction } from './supabaseClient';
import { inMemoryDb } from './inMemoryDatabase';

export function isValidEntityId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed !== 'undefined' &&
    trimmed !== 'null' &&
    trimmed !== 'NaN' &&
    !trimmed.startsWith('undefined_')
  );
}

export function formatRelativeTimestamp(raw: Date | string | null | undefined, fallback: string = 'Just now'): string {
  if (!raw) return fallback;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  if (Number.isNaN(ms)) return fallback;

  const diffMs = Math.max(0, Date.now() - ms);
  if (diffMs < 60_000) return 'Just now';

  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;

  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function mapDocumentRow(row: any): DocumentRecord {
  return {
    id: row.id,
    userId: row.user_id,
    notebookId: row.notebook_id,
    originalFileName: row.original_file_name,
    storageFileName: row.storage_file_name,
    storagePath: row.storage_path,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size || 0),
    fileHash: row.file_hash || undefined,
    uploadDate: row.upload_date ? new Date(row.upload_date).toISOString() : new Date().toISOString(),
    status: row.status as DocumentStatus,
    currentStage: row.current_stage,
    progress: Number(row.progress || 0),
    message: row.message || '',
    processedPages: Number(row.processed_pages || 0),
    totalPages: Number(row.total_pages || 1),
    chunkCount: Number(row.chunk_count || 0),
    error: row.error || null,
    metrics: (row.metrics as DocumentMetrics | null) || undefined,
  };
}

function mapChunkRow(row: any): DocumentChunk {
  return {
    id: row.id,
    documentId: row.document_id,
    userId: row.user_id,
    notebookId: row.notebook_id,
    chunkIndex: Number(row.chunk_index || 0),
    pageStart: Number(row.page_start || 1),
    pageEnd: Number(row.page_end || 1),
    section: row.section || '',
    heading: row.heading || '',
    text: row.text,
    tokenEstimate: Number(row.token_estimate || 0),
    extractionMethod: row.extraction_method === 'ocr' ? 'ocr' : 'text',
    sourceDocName: row.source_doc_name,
  };
}

function mapJobRow(row: any): ProcessingJobRecord {
  return {
    id: row.id,
    documentId: row.document_id,
    userId: row.user_id,
    notebookId: row.notebook_id,
    status: row.status,
    provider: row.provider,
    qstashMessageId: row.qstash_message_id || null,
    attempts: Number(row.attempts || 0),
    maxAttempts: Number(row.max_attempts || 3),
    lastError: row.last_error || null,
    lockedAt: row.locked_at ? new Date(row.locked_at).toISOString() : null,
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
  };
}

class PostgresDatabase {
  // ============================================================
  // USERS
  // ============================================================
  async getUserProfile(userId: string): Promise<UserProfileRecord | null> {
    if (!isValidEntityId(userId)) return null;
    const res = await pgQuery(
      `SELECT id, email, name, avatar, degree, semester, university, created_at, updated_at
       FROM public.users WHERE id = $1 LIMIT 1`,
      [userId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      avatar: r.avatar || 'ST',
      degree: r.degree,
      semester: r.semester,
      university: r.university,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async updateUserProfile(
    userId: string,
    updates: Partial<Pick<UserProfileRecord, 'name' | 'degree' | 'semester' | 'university' | 'avatar'>>
  ): Promise<UserProfileRecord | null> {
    if (!isValidEntityId(userId)) return null;
    const res = await pgQuery(
      `UPDATE public.users
       SET
         name = COALESCE($2, name),
         degree = COALESCE($3, degree),
         semester = COALESCE($4, semester),
         university = COALESCE($5, university),
         avatar = COALESCE($6, avatar),
         updated_at = NOW()
       WHERE id = $1
       RETURNING id, email, name, avatar, degree, semester, university, created_at, updated_at`,
      [
        userId,
        updates.name?.trim() || null,
        updates.degree?.trim() || null,
        updates.semester?.trim() || null,
        updates.university?.trim() || null,
        updates.avatar?.trim() || null,
      ]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      avatar: r.avatar || 'ST',
      degree: r.degree,
      semester: r.semester,
      university: r.university,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  // ============================================================
  // NOTEBOOKS
  // ============================================================
  async getNotebooks(userId: string): Promise<Array<NotebookRecord & { documents: DocumentRecord[]; documentsCount: number }>> {
    if (!isValidEntityId(userId)) return [];
    const nbRes = await pgQuery(
      `SELECT id, user_id, title, code, description, icon_name, accent_color, progress, last_studied, created_at, updated_at
       FROM public.notebooks
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );

    const docsRes = await pgQuery(
      `SELECT * FROM public.documents
       WHERE user_id = $1
       ORDER BY upload_date DESC`,
      [userId]
    );

    const docsByNotebook = new Map<string, DocumentRecord[]>();
    for (const row of docsRes.rows) {
      const mapped = mapDocumentRow(row);
      const list = docsByNotebook.get(mapped.notebookId) || [];
      list.push(mapped);
      docsByNotebook.set(mapped.notebookId, list);
    }

    return nbRes.rows.map((row) => {
      const docs = docsByNotebook.get(row.id) || [];
      return {
        id: row.id,
        userId: row.user_id,
        title: row.title,
        code: row.code || '',
        description: row.description || '',
        iconName: row.icon_name || 'BookOpen',
        accentColor: row.accent_color || '#2563EB',
        progress: Number(row.progress || 0),
        lastStudied: formatRelativeTimestamp(row.updated_at || row.created_at, row.last_studied || 'Just now'),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        documentsCount: docs.length,
        documents: docs,
      };
    });
  }

  async getNotebook(notebookId: string, userId: string): Promise<NotebookRecord | null> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return null;
    const res = await pgQuery(
      `SELECT id, user_id, title, code, description, icon_name, accent_color, progress, last_studied, created_at, updated_at
       FROM public.notebooks
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [notebookId, userId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      title: r.title,
      code: r.code || '',
      description: r.description || '',
      iconName: r.icon_name || 'BookOpen',
      accentColor: r.accent_color || '#2563EB',
      progress: Number(r.progress || 0),
      lastStudied: formatRelativeTimestamp(r.updated_at || r.created_at, r.last_studied || 'Just now'),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async createNotebook(
    userId: string,
    input: { id?: string; title: string; code?: string; description?: string; iconName?: string; accentColor?: string }
  ): Promise<NotebookRecord> {
    if (!isValidEntityId(userId)) {
      throw new Error('Valid authenticated userId is required.');
    }
    const id = input.id && isValidEntityId(input.id) ? input.id.trim() : `nb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const title = (input.title || '').trim();
    if (!title) {
      throw new Error('Notebook title is required.');
    }

    const res = await pgQuery(
      `INSERT INTO public.notebooks (id, user_id, title, code, description, icon_name, accent_color, progress, last_studied)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'Just now')
       RETURNING id, user_id, title, code, description, icon_name, accent_color, progress, last_studied, created_at, updated_at`,
      [
        id,
        userId,
        title,
        (input.code || '').trim(),
        (input.description || 'Custom study notebook for course preparation.').trim(),
        input.iconName || 'BookOpen',
        input.accentColor || '#2563EB',
      ]
    );

    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      title: r.title,
      code: r.code || '',
      description: r.description || '',
      iconName: r.icon_name || 'BookOpen',
      accentColor: r.accent_color || '#2563EB',
      progress: Number(r.progress || 0),
      lastStudied: r.last_studied || 'Just now',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async deleteNotebook(notebookId: string, userId: string): Promise<{ deleted: boolean; storagePaths: string[]; title?: string }> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) {
      return { deleted: false, storagePaths: [] };
    }

    return withTransaction(async (client: PoolClient) => {
      const nbRes = await client.query<{ id: string; title: string }>(
        `SELECT id, title FROM public.notebooks WHERE id = $1 AND user_id = $2`,
        [notebookId, userId]
      );
      if (!nbRes.rows[0]) {
        return { deleted: false, storagePaths: [] };
      }

      const docsRes = await client.query<{ storage_path: string }>(
        `SELECT storage_path FROM public.documents WHERE notebook_id = $1 AND user_id = $2`,
        [notebookId, userId]
      );
      const storagePaths = docsRes.rows.map((r) => r.storage_path).filter(Boolean);

      await client.query(`DELETE FROM public.notebooks WHERE id = $1 AND user_id = $2`, [notebookId, userId]);
      return { deleted: true, storagePaths, title: nbRes.rows[0].title };
    });
  }

  // ============================================================
  // DOCUMENTS & PROCESSING JOBS
  // ============================================================
  async findDuplicateDocument(userId: string, notebookId: string, fileHash: string): Promise<DocumentRecord | null> {
    if (!isValidEntityId(userId) || !isValidEntityId(notebookId) || !fileHash) return null;
    const res = await pgQuery(
      `SELECT * FROM public.documents
       WHERE user_id = $1 AND notebook_id = $2 AND file_hash = $3
       LIMIT 1`,
      [userId, notebookId, fileHash]
    );
    return res.rows[0] ? mapDocumentRow(res.rows[0]) : null;
  }

  async createDocumentWithJob(
    doc: DocumentRecord,
    job: Pick<ProcessingJobRecord, 'id' | 'provider' | 'qstashMessageId'>
  ): Promise<{ document: DocumentRecord; job: ProcessingJobRecord }> {
    if (!isValidEntityId(doc.id) || !isValidEntityId(doc.userId) || !isValidEntityId(doc.notebookId)) {
      throw new Error('Cannot create document without valid IDs.');
    }

    return withTransaction(async (client: PoolClient) => {
      // Verify notebook belongs to user
      const nbCheck = await client.query(
        `SELECT id FROM public.notebooks WHERE id = $1 AND user_id = $2 LIMIT 1`,
        [doc.notebookId, doc.userId]
      );
      if (!nbCheck.rows[0]) {
        throw new Error('Selected notebook was not found for your account.');
      }

      const docRes = await client.query(
        `INSERT INTO public.documents (
           id, user_id, notebook_id, original_file_name, storage_file_name, storage_path,
           mime_type, file_size, file_hash, upload_date, status, current_stage, progress,
           message, processed_pages, total_pages, chunk_count, error, metrics
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11, $12, $13,
           $14, $15, $16, $17, $18, $19::jsonb
         )
         RETURNING *`,
        [
          doc.id.trim(),
          doc.userId.trim(),
          doc.notebookId.trim(),
          doc.originalFileName,
          doc.storageFileName,
          doc.storagePath,
          doc.mimeType || 'application/pdf',
          doc.fileSize || 0,
          doc.fileHash || null,
          doc.uploadDate || new Date().toISOString(),
          doc.status || 'UPLOADED',
          doc.currentStage || 'Document uploaded and queued',
          doc.progress ?? 20,
          doc.message || 'Queued for background processing',
          doc.processedPages ?? 0,
          doc.totalPages ?? 1,
          doc.chunkCount ?? 0,
          doc.error || null,
          doc.metrics ? JSON.stringify(doc.metrics) : null,
        ]
      );

      const jobRes = await client.query(
        `INSERT INTO public.processing_jobs (
           id, document_id, user_id, notebook_id, status, provider, qstash_message_id, attempts, max_attempts
         ) VALUES ($1, $2, $3, $4, 'QUEUED', $5, $6, 0, 3)
         RETURNING *`,
        [job.id, doc.id.trim(), doc.userId.trim(), doc.notebookId.trim(), job.provider, job.qstashMessageId || null]
      );

      return {
        document: mapDocumentRow(docRes.rows[0]),
        job: mapJobRow(jobRes.rows[0]),
      };
    });
  }

  async getDocument(id: string, userId?: string): Promise<DocumentRecord | undefined> {
    if (!isValidEntityId(id)) return undefined;
    const res = userId
      ? await pgQuery(`SELECT * FROM public.documents WHERE id = $1 AND user_id = $2 LIMIT 1`, [id, userId])
      : await pgQuery(`SELECT * FROM public.documents WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapDocumentRow(res.rows[0]) : undefined;
  }

  async getAllDocuments(userId: string, notebookId?: string): Promise<DocumentRecord[]> {
    if (!isValidEntityId(userId)) return [];
    const res = notebookId
      ? await pgQuery(
          `SELECT * FROM public.documents WHERE user_id = $1 AND notebook_id = $2 ORDER BY upload_date DESC`,
          [userId, notebookId]
        )
      : await pgQuery(
          `SELECT * FROM public.documents WHERE user_id = $1 ORDER BY upload_date DESC`,
          [userId]
        );
    return res.rows.map(mapDocumentRow);
  }

  async updateDocument(id: string, updates: Partial<DocumentRecord>): Promise<DocumentRecord | undefined> {
    if (!isValidEntityId(id)) return undefined;
    const res = await pgQuery(
      `UPDATE public.documents
       SET
         status = COALESCE($2, status),
         current_stage = COALESCE($3, current_stage),
         progress = COALESCE($4, progress),
         message = COALESCE($5, message),
         processed_pages = COALESCE($6, processed_pages),
         total_pages = COALESCE($7, total_pages),
         chunk_count = COALESCE($8, chunk_count),
         error = CASE WHEN $9::boolean THEN $10 ELSE error END,
         metrics = COALESCE($11::jsonb, metrics),
         updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        updates.status ?? null,
        updates.currentStage ?? null,
        updates.progress !== undefined ? updates.progress : null,
        updates.message ?? null,
        updates.processedPages !== undefined ? updates.processedPages : null,
        updates.totalPages !== undefined ? updates.totalPages : null,
        updates.chunkCount !== undefined ? updates.chunkCount : null,
        updates.error !== undefined,
        updates.error ?? null,
        updates.metrics ? JSON.stringify(updates.metrics) : null,
      ]
    );
    return res.rows[0] ? mapDocumentRow(res.rows[0]) : undefined;
  }

  async deleteDocument(id: string, userId: string): Promise<{ deleted: boolean; storagePath?: string; fileName?: string }> {
    if (!isValidEntityId(id) || !isValidEntityId(userId)) return { deleted: false };
    const res = await pgQuery<{ storage_path: string; original_file_name: string }>(
      `DELETE FROM public.documents
       WHERE id = $1 AND user_id = $2
       RETURNING storage_path, original_file_name`,
      [id, userId]
    );
    if (!res.rows[0]) return { deleted: false };
    return {
      deleted: true,
      storagePath: res.rows[0].storage_path,
      fileName: res.rows[0].original_file_name,
    };
  }

  // ============================================================
  // PROCESSING JOBS (LEASE + HEARTBEAT RECOVERY)
  // ============================================================
  async heartbeatProcessingJob(jobId: string): Promise<void> {
    if (!isValidEntityId(jobId)) return;
    await pgQuery(
      `UPDATE public.processing_jobs
       SET locked_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'RUNNING'`,
      [jobId]
    );
  }

  async claimProcessingJob(
    documentId: string,
    leaseTimeoutMs: number = config.JOB_LEASE_TIMEOUT_MS
  ): Promise<ProcessingJobRecord | null> {
    if (!isValidEntityId(documentId)) return null;
    const safeLeaseMs = Math.max(1000, Math.floor(leaseTimeoutMs));
    const res = await pgQuery(
      `UPDATE public.processing_jobs
       SET
         status = 'RUNNING',
         attempts = attempts + 1,
         last_error = CASE
           WHEN status = 'RUNNING' THEN 'Recovered abandoned processing job after heartbeat lease expiration.'
           ELSE last_error
         END,
         locked_at = NOW(),
         started_at = COALESCE(started_at, NOW()),
         updated_at = NOW()
       WHERE id = (
         SELECT id FROM public.processing_jobs
         WHERE document_id = $1
           AND (
             status = 'QUEUED'
             OR (
               status = 'RUNNING'
               AND COALESCE(locked_at, updated_at, started_at, created_at) < NOW() - ($2::bigint * INTERVAL '1 millisecond')
             )
             OR (
               status = 'FAILED'
               AND NOT EXISTS (
                 SELECT 1 FROM public.processing_jobs pj_active
                 WHERE pj_active.document_id = $1
                   AND pj_active.status IN ('QUEUED', 'RUNNING')
               )
             )
           )
         ORDER BY
           CASE status
             WHEN 'QUEUED' THEN 0
             WHEN 'RUNNING' THEN 1
             ELSE 2
           END ASC,
           created_at DESC
         LIMIT 1
       )
       RETURNING *`,
      [documentId, safeLeaseMs]
    );
    return res.rows[0] ? mapJobRow(res.rows[0]) : null;
  }

  async createOrResetRetryJob(
    doc: DocumentRecord,
    provider: 'qstash' | 'inline' | 'local',
    leaseTimeoutMs: number = config.JOB_LEASE_TIMEOUT_MS,
    forceRecoverStaleLocal: boolean = false
  ): Promise<ProcessingJobRecord> {
    const safeLeaseMs = Math.max(1000, Math.floor(leaseTimeoutMs));
    return withTransaction(async (client: PoolClient) => {
      const active = await client.query(
        `SELECT * FROM public.processing_jobs
         WHERE document_id = $1
           AND (
             status = 'QUEUED'
             OR (
               status = 'RUNNING'
               AND COALESCE(locked_at, updated_at, started_at, created_at) >= NOW() - ($2::bigint * INTERVAL '1 millisecond')
             )
           )
         ORDER BY created_at DESC
         LIMIT 1`,
        [doc.id, safeLeaseMs]
      );
      if (active.rows[0]) {
        const activeRow = active.rows[0];
        const isOrphanedLocal =
          forceRecoverStaleLocal &&
          (activeRow.provider === 'local' || activeRow.provider === 'inline');

        if (!isOrphanedLocal) {
          return mapJobRow(activeRow);
        }

        if (activeRow.status === 'QUEUED') {
          const updatedQueued = await client.query(
            `UPDATE public.processing_jobs
             SET provider = $2,
                 locked_at = NULL,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [activeRow.id, provider]
          );
          await client.query(
            `UPDATE public.documents
             SET status = 'UPLOADED',
                 current_stage = 'Queued for retry',
                 progress = 20,
                 message = 'Document re-queued for background processing...',
                 error = NULL,
                 updated_at = NOW()
             WHERE id = $1`,
            [doc.id]
          );
          return mapJobRow(updatedQueued.rows[0]);
        }

        // Mark orphaned local RUNNING job failed so a clean retry job can be queued immediately
        await client.query(
          `UPDATE public.processing_jobs
           SET status = 'FAILED',
               last_error = 'Previous local processing worker terminated unexpectedly (recovered on retry).',
               updated_at = NOW()
           WHERE id = $1`,
          [activeRow.id]
        );
      }

      // Close any genuinely abandoned RUNNING jobs whose heartbeat lease expired
      await client.query(
        `UPDATE public.processing_jobs
         SET status = 'FAILED',
             last_error = 'Previous processing worker heartbeat expired (abandoned job recovered).',
             updated_at = NOW()
         WHERE document_id = $1
           AND status = 'RUNNING'
           AND COALESCE(locked_at, updated_at, started_at, created_at) < NOW() - ($2::bigint * INTERVAL '1 millisecond')`,
        [doc.id, safeLeaseMs]
      );

      const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const res = await client.query(
        `INSERT INTO public.processing_jobs (
           id, document_id, user_id, notebook_id, status, provider, attempts, max_attempts
         ) VALUES ($1, $2, $3, $4, 'QUEUED', $5, 0, 3)
         RETURNING *`,
        [jobId, doc.id, doc.userId, doc.notebookId, provider]
      );

      await client.query(
        `UPDATE public.documents
         SET status = 'UPLOADED',
             current_stage = 'Queued for retry',
             progress = 20,
             message = 'Document re-queued for background processing...',
             error = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [doc.id]
      );

      return mapJobRow(res.rows[0]);
    });
  }

  async recoverStaleLocalJobsOnStartup(): Promise<Array<{ document: DocumentRecord; job: ProcessingJobRecord }>> {
    return withTransaction(async (client: PoolClient) => {
      const recovered: Array<{ document: DocumentRecord; job: ProcessingJobRecord }> = [];

      // 1. Recover any local/inline QUEUED or RUNNING jobs stranded by a prior server shutdown/crash
      const strandedJobsRes = await client.query(
        `SELECT pj.*
         FROM public.processing_jobs pj
         INNER JOIN public.documents d ON d.id = pj.document_id
         WHERE pj.status IN ('QUEUED', 'RUNNING')
           AND pj.provider IN ('local', 'inline')
           AND d.status NOT IN ('COMPLETED', 'FAILED')
         ORDER BY pj.created_at ASC`
      );

      for (const jobRow of strandedJobsRes.rows) {
        const attempts = Number(jobRow.attempts || 0);
        const maxAttempts = Number(jobRow.max_attempts || 3);

        if (jobRow.status === 'RUNNING' && attempts >= maxAttempts) {
          const failMsg =
            'Document processing was interrupted repeatedly across server restarts. Click Retry Indexing to try again.';
          await client.query(
            `UPDATE public.processing_jobs
             SET status = 'FAILED', last_error = $2, updated_at = NOW()
             WHERE id = $1`,
            [jobRow.id, failMsg]
          );
          await client.query(
            `UPDATE public.documents
             SET status = 'FAILED',
                 current_stage = 'Processing Failed',
                 message = 'Ingestion pipeline was interrupted.',
                 error = $2,
                 updated_at = NOW()
             WHERE id = $1`,
            [jobRow.document_id, failMsg]
          );
          continue;
        }

        const updatedJobRes = await client.query(
          `UPDATE public.processing_jobs
           SET status = 'QUEUED',
               provider = 'local',
               locked_at = NULL,
               last_error = CASE
                 WHEN status = 'RUNNING' THEN 'Recovered interrupted local processing job on server startup.'
                 ELSE last_error
               END,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [jobRow.id]
        );

        const updatedDocRes = await client.query(
          `UPDATE public.documents
           SET status = 'UPLOADED',
               current_stage = 'Recovering interrupted job',
               progress = 20,
               message = 'Server restarted during processing. Resuming document ingestion...',
               error = NULL,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [jobRow.document_id]
        );

        if (updatedDocRes.rows[0] && updatedJobRes.rows[0]) {
          recovered.push({
            document: mapDocumentRow(updatedDocRes.rows[0]),
            job: mapJobRow(updatedJobRes.rows[0]),
          });
        }
      }

      // 2. Also detect any orphaned in-progress documents without an active QUEUED/RUNNING job
      const orphanedDocsRes = await client.query(
        `SELECT d.*
         FROM public.documents d
         WHERE d.status NOT IN ('COMPLETED', 'FAILED')
           AND NOT EXISTS (
             SELECT 1 FROM public.processing_jobs pj
             WHERE pj.document_id = d.id
               AND pj.status IN ('QUEUED', 'RUNNING')
           )
         ORDER BY d.upload_date ASC`
      );

      for (const docRow of orphanedDocsRes.rows) {
        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const jobRes = await client.query(
          `INSERT INTO public.processing_jobs (
             id, document_id, user_id, notebook_id, status, provider, attempts, max_attempts
           ) VALUES ($1, $2, $3, $4, 'QUEUED', 'local', 0, 3)
           RETURNING *`,
          [jobId, docRow.id, docRow.user_id, docRow.notebook_id]
        );
        const docRes = await client.query(
          `UPDATE public.documents
           SET status = 'UPLOADED',
               current_stage = 'Recovering queued document',
               progress = 20,
               message = 'Resuming orphaned document ingestion job...',
               error = NULL,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [docRow.id]
        );
        if (docRes.rows[0] && jobRes.rows[0]) {
          recovered.push({
            document: mapDocumentRow(docRes.rows[0]),
            job: mapJobRow(jobRes.rows[0]),
          });
        }
      }

      return recovered;
    });
  }

  async updateJobProviderRef(jobId: string, provider: 'qstash' | 'inline' | 'local', qstashMessageId?: string): Promise<void> {
    await pgQuery(
      `UPDATE public.processing_jobs
       SET provider = $2, qstash_message_id = COALESCE($3, qstash_message_id), updated_at = NOW()
       WHERE id = $1`,
      [jobId, provider, qstashMessageId || null]
    );
  }

  async requeueContinuationJob(jobId: string, qstashMessageId?: string): Promise<void> {
    if (!isValidEntityId(jobId)) return;
    await pgQuery(
      `UPDATE public.processing_jobs
       SET status = 'QUEUED',
           locked_at = NULL,
           attempts = 0,
           qstash_message_id = COALESCE($2, qstash_message_id),
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [jobId, qstashMessageId || null]
    );
  }

  async completeProcessingJob(jobId: string): Promise<void> {
    await pgQuery(
      `UPDATE public.processing_jobs
       SET status = 'COMPLETED', completed_at = NOW(), last_error = NULL, updated_at = NOW()
       WHERE id = $1`,
      [jobId]
    );
  }

  async failProcessingJob(jobId: string, errorMessage: string): Promise<void> {
    await pgQuery(
      `UPDATE public.processing_jobs
       SET status = 'FAILED', last_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [jobId, errorMessage.slice(0, 1000)]
    );
  }

  async getLatestProcessingJob(documentId: string, userId: string): Promise<ProcessingJobRecord | null> {
    if (!isValidEntityId(documentId) || !isValidEntityId(userId)) return null;
    const res = await pgQuery(
      `SELECT * FROM public.processing_jobs
       WHERE document_id = $1 AND user_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [documentId, userId]
    );
    return res.rows[0] ? mapJobRow(res.rows[0]) : null;
  }

  // ============================================================
  // CHUNKS & VECTOR EMBEDDINGS (TRANSACTIONAL)
  // ============================================================
  async saveDocumentChunksAndVectors(
    documentId: string,
    userId: string,
    notebookId: string,
    chunks: DocumentChunk[],
    vectors: number[][]
  ): Promise<void> {
    if (!isValidEntityId(documentId) || !isValidEntityId(userId) || !isValidEntityId(notebookId)) {
      throw new Error('Valid documentId, userId, and notebookId are required to store chunks.');
    }
    if (chunks.length !== vectors.length) {
      throw new Error('Chunk count and embedding vector count mismatch.');
    }

    await withTransaction(async (client: PoolClient) => {
      // Remove existing chunks/vectors for idempotency on retry
      await client.query(`DELETE FROM public.vector_embeddings WHERE document_id = $1`, [documentId]);
      await client.query(`DELETE FROM public.document_chunks WHERE document_id = $1`, [documentId]);

      const BATCH_SIZE = 50;
      for (let start = 0; start < chunks.length; start += BATCH_SIZE) {
        const end = Math.min(chunks.length, start + BATCH_SIZE);
        const chunkPlaceholders: string[] = [];
        const chunkParams: any[] = [];
        const vecPlaceholders: string[] = [];
        const vecParams: any[] = [];

        for (let i = start; i < end; i++) {
          const c = chunks[i];
          const vecLiteral = formatVectorLiteral(vectors[i]);

          const cpBase = chunkParams.length;
          chunkPlaceholders.push(
            `($${cpBase + 1}, $${cpBase + 2}, $${cpBase + 3}, $${cpBase + 4}, $${cpBase + 5}, $${cpBase + 6}, $${cpBase + 7}, $${cpBase + 8}, $${cpBase + 9}, $${cpBase + 10}, $${cpBase + 11}, $${cpBase + 12}, $${cpBase + 13})`
          );
          chunkParams.push(
            c.id,
            documentId,
            userId,
            notebookId,
            c.chunkIndex,
            c.pageStart,
            c.pageEnd,
            c.section || '',
            c.heading || '',
            c.text,
            c.tokenEstimate,
            c.extractionMethod === 'ocr' ? 'ocr' : 'text',
            c.sourceDocName
          );

          const vpBase = vecParams.length;
          vecPlaceholders.push(
            `($${vpBase + 1}, $${vpBase + 2}, $${vpBase + 3}, $${vpBase + 4}, $${vpBase + 5}::vector)`
          );
          vecParams.push(c.id, documentId, userId, notebookId, vecLiteral);
        }

        await client.query(
          `INSERT INTO public.document_chunks (
             id, document_id, user_id, notebook_id, chunk_index,
             page_start, page_end, section, heading, text,
             token_estimate, extraction_method, source_doc_name
           ) VALUES ${chunkPlaceholders.join(', ')}`,
          chunkParams
        );

        await client.query(
          `INSERT INTO public.vector_embeddings (
             chunk_id, document_id, user_id, notebook_id, embedding
           ) VALUES ${vecPlaceholders.join(', ')}`,
          vecParams
        );
      }
    });
  }

  async getDocumentChunks(documentId: string, userId?: string): Promise<DocumentChunk[]> {
    if (!isValidEntityId(documentId)) return [];
    const res = userId
      ? await pgQuery(
          `SELECT * FROM public.document_chunks WHERE document_id = $1 AND user_id = $2 ORDER BY chunk_index ASC`,
          [documentId, userId]
        )
      : await pgQuery(
          `SELECT * FROM public.document_chunks WHERE document_id = $1 ORDER BY chunk_index ASC`,
          [documentId]
        );
    return res.rows.map(mapChunkRow);
  }

  async getNotebookChunks(
    notebookId: string,
    userId: string,
    documentId?: string
  ): Promise<DocumentChunk[]> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return [];
    const res = documentId && isValidEntityId(documentId)
      ? await pgQuery(
          `SELECT dc.*
           FROM public.document_chunks dc
           INNER JOIN public.documents d ON d.id = dc.document_id
           WHERE dc.notebook_id = $1
             AND dc.user_id = $2
             AND dc.document_id = $3
             AND d.status = 'COMPLETED'
           ORDER BY dc.chunk_index ASC`,
          [notebookId, userId, documentId]
        )
      : await pgQuery(
          `SELECT dc.*
           FROM public.document_chunks dc
           INNER JOIN public.documents d ON d.id = dc.document_id
           WHERE dc.notebook_id = $1
             AND dc.user_id = $2
             AND d.status = 'COMPLETED'
           ORDER BY d.upload_date DESC, dc.chunk_index ASC`,
          [notebookId, userId]
        );
    return res.rows.map(mapChunkRow);
  }

  async searchNotebookChunksLexical(params: {
    userId: string;
    notebookId: string;
    documentId?: string;
    terms: string[];
    synonymTerms?: string[];
    limit?: number;
  }): Promise<DocumentChunk[]> {
    const {
      userId,
      notebookId,
      documentId,
      terms,
      synonymTerms = [],
      limit = config.MAX_LEXICAL_CANDIDATES,
    } = params;
    if (!isValidEntityId(userId) || !isValidEntityId(notebookId)) {
      return [];
    }

    const normalizeTerms = (raw: string[], maxCount: number): string[] =>
      Array.from(
        new Set(
          (raw || [])
            .map((t) => String(t || '').trim().toLowerCase())
            .filter((t) => t.length >= 2 && t.length <= 48 && /[a-z0-9]/.test(t))
        )
      ).slice(0, maxCount);

    const cleanCoreTerms = normalizeTerms(terms, 24);
    const coreSet = new Set(cleanCoreTerms);
    const cleanSynonymTerms = normalizeTerms(synonymTerms, 20).filter((t) => !coreSet.has(t));

    if (cleanCoreTerms.length === 0 && cleanSynonymTerms.length === 0) {
      return [];
    }

    const toPatterns = (list: string[]): string[] =>
      list.map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);

    const corePatterns = toPatterns(cleanCoreTerms);
    const synPatterns = toPatterns(cleanSynonymTerms);
    const safeDocId = documentId && isValidEntityId(documentId) ? documentId.trim() : null;
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const strategyLimit = Math.min(safeLimit, Math.max(25, Math.ceil(safeLimit * 0.65)));

    const res = await pgQuery(
      `WITH core_terms AS (
         SELECT term,
                pat,
                plainto_tsquery('english', term) AS tsq
         FROM unnest($4::text[], $5::text[]) AS t(term, pat)
         WHERE length(term) >= 2
       ),
       syn_terms AS (
         SELECT term,
                pat,
                plainto_tsquery('english', term) AS tsq
         FROM unnest($6::text[], $7::text[]) AS t(term, pat)
         WHERE length(term) >= 2
       ),
       all_terms AS (
         SELECT term, pat, tsq, TRUE AS is_core FROM core_terms
         UNION ALL
         SELECT term, pat, tsq, FALSE AS is_core FROM syn_terms
       ),
       combined_all_tsq AS (
         SELECT NULLIF(string_agg(DISTINCT tsq::text, ' | '), '')::tsquery AS q
         FROM all_terms
         WHERE tsq::text <> ''
       ),
       scoped_chunks AS (
         SELECT dc.*,
                coalesce(dc.heading, '') || ' ' || coalesce(dc.section, '') AS head_text,
                to_tsvector(
                  'english',
                  coalesce(dc.heading, '') || ' ' || coalesce(dc.section, '') || ' ' || dc.text
                ) AS doc_tsv
         FROM public.document_chunks dc
         INNER JOIN public.documents d ON d.id = dc.document_id
         WHERE dc.user_id = $1::uuid
           AND dc.notebook_id = $2::text
           AND d.status = 'COMPLETED'
           AND ($3::text IS NULL OR dc.document_id = $3::text)
       ),
       corpus_stats AS (
         SELECT GREATEST(COUNT(*), 1)::double precision AS total_docs
         FROM scoped_chunks
       ),
       matched_pool AS (
         SELECT sc.*
         FROM scoped_chunks sc
         WHERE (
           ((SELECT q FROM combined_all_tsq) IS NOT NULL AND sc.doc_tsv @@ (SELECT q FROM combined_all_tsq))
           OR sc.text ILIKE ANY($5::text[])
           OR sc.head_text ILIKE ANY($5::text[])
           OR sc.text ILIKE ANY($7::text[])
           OR sc.head_text ILIKE ANY($7::text[])
         )
       ),
       term_df AS (
         SELECT at.term,
                at.pat,
                at.tsq,
                at.is_core,
                LN(
                  ((SELECT total_docs FROM corpus_stats) + 1.0)
                  /
                  (
                    GREATEST(
                      COUNT(mp.id) FILTER (
                        WHERE (at.tsq::text <> '' AND mp.doc_tsv @@ at.tsq)
                           OR mp.head_text ILIKE at.pat
                           OR mp.text ILIKE at.pat
                      ),
                      0
                    )::double precision + 0.5
                  )
                ) AS idf
         FROM all_terms at
         LEFT JOIN matched_pool mp
           ON (at.tsq::text <> '' AND mp.doc_tsv @@ at.tsq)
           OR mp.head_text ILIKE at.pat
           OR mp.text ILIKE at.pat
         GROUP BY at.term, at.pat, at.tsq, at.is_core
       ),
       scored_pool AS (
         SELECT mp.*,
                (
                  COALESCE((
                    SELECT SUM(
                      td.idf
                      * (CASE WHEN td.is_core THEN 1.0 ELSE 0.22 END)
                      * (CASE WHEN mp.head_text ILIKE td.pat THEN 1.25 ELSE 1.0 END)
                    )
                    FROM term_df td
                    WHERE (td.tsq::text <> '' AND mp.doc_tsv @@ td.tsq)
                       OR mp.head_text ILIKE td.pat
                       OR mp.text ILIKE td.pat
                  ), 0.0)
                  +
                  COALESCE((
                    SELECT COUNT(DISTINCT td.term)::double precision * 1.8
                    FROM term_df td
                    WHERE td.is_core
                      AND (
                        (td.tsq::text <> '' AND mp.doc_tsv @@ td.tsq)
                        OR mp.head_text ILIKE td.pat
                        OR mp.text ILIKE td.pat
                      )
                  ), 0.0)
                ) AS idf_coverage_rank,
                (
                  CASE
                    WHEN (SELECT q FROM combined_all_tsq) IS NOT NULL AND mp.doc_tsv @@ (SELECT q FROM combined_all_tsq)
                    THEN ts_rank_cd(
                      setweight(to_tsvector('english', mp.head_text), 'A') ||
                      setweight(to_tsvector('english', mp.text), 'B'),
                      (SELECT q FROM combined_all_tsq)
                    ) * 2.0 + 1.0
                    ELSE 0.0
                  END
                  +
                  COALESCE((
                    SELECT COUNT(*)::double precision * 0.8
                    FROM unnest($5::text[]) AS pat
                    WHERE mp.head_text ILIKE pat
                  ), 0.0)
                  +
                  COALESCE((
                    SELECT COUNT(*)::double precision * 0.4
                    FROM unnest($5::text[]) AS pat
                    WHERE mp.text ILIKE pat
                  ), 0.0)
                  +
                  COALESCE((
                    SELECT COUNT(*)::double precision * 0.25
                    FROM unnest($7::text[]) AS pat
                    WHERE mp.head_text ILIKE pat OR mp.text ILIKE pat
                  ), 0.0)
                ) AS fts_lex_rank
         FROM matched_pool mp
       ),
       strategy_idf AS (
         SELECT *, idf_coverage_rank AS strategy_score
         FROM scored_pool
         ORDER BY idf_coverage_rank DESC, chunk_index ASC
         LIMIT $8::int
       ),
       strategy_fts AS (
         SELECT *, fts_lex_rank AS strategy_score
         FROM scored_pool
         ORDER BY fts_lex_rank DESC, chunk_index ASC
         LIMIT $8::int
       ),
       combined_candidates AS (
         SELECT *, 1 AS tier FROM strategy_idf
         UNION ALL
         SELECT *, 2 AS tier FROM strategy_fts
       ),
       deduped AS (
         SELECT DISTINCT ON (id) *
         FROM combined_candidates
         ORDER BY id, tier ASC, strategy_score DESC
       )
       SELECT *
       FROM deduped
       ORDER BY tier ASC, strategy_score DESC, chunk_index ASC
       LIMIT $9::int`,
      [
        userId,
        notebookId,
        safeDocId,
        cleanCoreTerms,
        corePatterns,
        cleanSynonymTerms,
        synPatterns,
        strategyLimit,
        safeLimit,
      ]
    );

    return res.rows.map(mapChunkRow);
  }

  async getChunksByPageRange(params: {
    userId: string;
    notebookId: string;
    pageStart: number;
    pageEnd: number;
    documentId?: string;
    documentIds?: string[];
    limit?: number;
  }): Promise<DocumentChunk[]> {
    const { userId, notebookId, pageStart, pageEnd, documentId, documentIds, limit = 24 } = params;
    if (!isValidEntityId(userId) || !isValidEntityId(notebookId)) {
      return [];
    }

    const safeStart = Math.max(1, Math.floor(pageStart));
    const safeEnd = Math.max(safeStart, Math.floor(pageEnd));
    const safeDocIds = Array.from(
      new Set([
        ...(documentId && isValidEntityId(documentId) ? [documentId.trim()] : []),
        ...((documentIds || []).filter(isValidEntityId).map((id) => id.trim())),
      ])
    );
    const safeLimit = Math.max(1, Math.min(60, Math.floor(limit)));

    const res = await pgQuery(
      `SELECT dc.*
       FROM public.document_chunks dc
       INNER JOIN public.documents d ON d.id = dc.document_id
       WHERE dc.user_id = $1::uuid
         AND dc.notebook_id = $2::text
         AND d.status = 'COMPLETED'
         AND ($3::text[] IS NULL OR dc.document_id = ANY($3::text[]))
         AND dc.page_start <= $5::int
         AND dc.page_end >= $4::int
       ORDER BY d.upload_date DESC, dc.chunk_index ASC
       LIMIT $6::int`,
      [userId, notebookId, safeDocIds.length > 0 ? safeDocIds : null, safeStart, safeEnd, safeLimit]
    );

    return res.rows.map(mapChunkRow);
  }

  async searchChunksBySectionOrHeading(params: {
    userId: string;
    notebookId: string;
    sectionQuery: string;
    documentId?: string;
    documentIds?: string[];
    limit?: number;
  }): Promise<DocumentChunk[]> {
    const { userId, notebookId, sectionQuery, documentId, documentIds, limit = 10 } = params;
    if (!isValidEntityId(userId) || !isValidEntityId(notebookId)) {
      return [];
    }

    const cleanQuery = (sectionQuery || '').trim();
    if (cleanQuery.length < 2) {
      return [];
    }

    const escapedPat = `%${cleanQuery.replace(/[\\%_]/g, '\\$&')}%`;
    const safeDocIds = Array.from(
      new Set([
        ...(documentId && isValidEntityId(documentId) ? [documentId.trim()] : []),
        ...((documentIds || []).filter(isValidEntityId).map((id) => id.trim())),
      ])
    );
    const docFilter = safeDocIds.length > 0 ? safeDocIds : null;
    const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));

    // 1. Check direct heading/section column matches first and pull their contiguous block
    const metaRes = await pgQuery(
      `WITH matched_anchor AS (
         SELECT dc.document_id,
                MIN(dc.chunk_index) AS start_idx,
                MAX(dc.chunk_index) AS end_idx
         FROM public.document_chunks dc
         INNER JOIN public.documents d ON d.id = dc.document_id
         WHERE dc.user_id = $1::uuid
           AND dc.notebook_id = $2::text
           AND d.status = 'COMPLETED'
           AND ($3::text[] IS NULL OR dc.document_id = ANY($3::text[]))
           AND (dc.heading ILIKE $4::text OR dc.section ILIKE $4::text)
         GROUP BY dc.document_id
       )
       SELECT dc.*
       FROM public.document_chunks dc
       INNER JOIN matched_anchor ma ON ma.document_id = dc.document_id
       INNER JOIN public.documents d ON d.id = dc.document_id
       WHERE dc.user_id = $1::uuid
         AND dc.notebook_id = $2::text
         AND d.status = 'COMPLETED'
         AND dc.chunk_index >= ma.start_idx
         AND dc.chunk_index <= LEAST(ma.end_idx, ma.start_idx + $5::int - 1)
       ORDER BY d.upload_date DESC, dc.chunk_index ASC
       LIMIT $5::int`,
      [userId, notebookId, docFilter, escapedPat, safeLimit]
    );

    if (metaRes.rows.length > 0) {
      return metaRes.rows.map(mapChunkRow);
    }

    // 2. Fallback: match structural markers inside chunk text (e.g. TOC or inline "(Part V.—The Union)" / "Chapter 4")
    const textRes = await pgQuery(
      `SELECT dc.*
       FROM public.document_chunks dc
       INNER JOIN public.documents d ON d.id = dc.document_id
       WHERE dc.user_id = $1::uuid
         AND dc.notebook_id = $2::text
         AND d.status = 'COMPLETED'
         AND ($3::text[] IS NULL OR dc.document_id = ANY($3::text[]))
         AND dc.text ILIKE $4::text
       ORDER BY
         CASE WHEN dc.page_start > 15 THEN 0 ELSE 1 END,
         dc.chunk_index ASC
       LIMIT $5::int`,
      [userId, notebookId, docFilter, escapedPat, safeLimit]
    );

    return textRes.rows.map(mapChunkRow);
  }

  async getDocumentOutlineSummary(params: {
    userId: string;
    notebookId: string;
    documentId?: string;
    documentIds?: string[];
  }): Promise<
    Array<{
      documentId: string;
      fileName: string;
      totalPages: number;
      section: string;
      heading: string;
      firstPage: number;
      lastPage: number;
      chunkCount: number;
    }>
  > {
    const { userId, notebookId, documentId, documentIds } = params;
    if (!isValidEntityId(userId) || !isValidEntityId(notebookId)) {
      return [];
    }

    const safeDocIds = Array.from(
      new Set([
        ...(documentId && isValidEntityId(documentId) ? [documentId.trim()] : []),
        ...((documentIds || []).filter(isValidEntityId).map((id) => id.trim())),
      ])
    );
    const res = await pgQuery(
      `SELECT dc.document_id,
              d.original_file_name AS file_name,
              d.total_pages,
              COALESCE(NULLIF(TRIM(dc.section), ''), 'Document Body') AS section,
              COALESCE(NULLIF(TRIM(dc.heading), ''), COALESCE(NULLIF(TRIM(dc.section), ''), 'Overview')) AS heading,
              MIN(dc.page_start)::int AS first_page,
              MAX(dc.page_end)::int AS last_page,
              COUNT(*)::int AS chunk_count
       FROM public.document_chunks dc
       INNER JOIN public.documents d ON d.id = dc.document_id
       WHERE dc.user_id = $1::uuid
         AND dc.notebook_id = $2::text
         AND d.status = 'COMPLETED'
         AND ($3::text[] IS NULL OR dc.document_id = ANY($3::text[]))
       GROUP BY dc.document_id, d.original_file_name, d.total_pages, d.upload_date,
                COALESCE(NULLIF(TRIM(dc.section), ''), 'Document Body'),
                COALESCE(NULLIF(TRIM(dc.heading), ''), COALESCE(NULLIF(TRIM(dc.section), ''), 'Overview'))
       ORDER BY d.upload_date DESC, MIN(dc.page_start) ASC
       LIMIT 100`,
      [userId, notebookId, safeDocIds.length > 0 ? safeDocIds : null]
    );

    return res.rows.map((r) => ({
      documentId: r.document_id,
      fileName: r.file_name,
      totalPages: Number(r.total_pages || 1),
      section: r.section,
      heading: r.heading,
      firstPage: Number(r.first_page || 1),
      lastPage: Number(r.last_page || 1),
      chunkCount: Number(r.chunk_count || 0),
    }));
  }

  async getNotebookOverviewChunks(params: {
    userId: string;
    notebookId: string;
    documentId?: string;
    documentIds?: string[];
    maxTotalChunks?: number;
  }): Promise<DocumentChunk[]> {
    const { userId, notebookId, documentId, documentIds, maxTotalChunks = 10 } = params;
    if (!isValidEntityId(userId) || !isValidEntityId(notebookId)) {
      return [];
    }

    const safeDocIds = Array.from(
      new Set([
        ...(documentId && isValidEntityId(documentId) ? [documentId.trim()] : []),
        ...((documentIds || []).filter(isValidEntityId).map((id) => id.trim())),
      ])
    );
    const safeMax = Math.max(2, Math.min(40, Math.floor(maxTotalChunks)));

    const res = await pgQuery(
      `WITH ranked AS (
         SELECT dc.*,
                d.upload_date,
                ROW_NUMBER() OVER (PARTITION BY dc.document_id ORDER BY dc.chunk_index ASC) AS rn,
                COUNT(*) OVER (PARTITION BY dc.document_id) AS doc_total
         FROM public.document_chunks dc
         INNER JOIN public.documents d ON d.id = dc.document_id
         WHERE dc.user_id = $1::uuid
           AND dc.notebook_id = $2::text
           AND d.status = 'COMPLETED'
           AND ($3::text[] IS NULL OR dc.document_id = ANY($3::text[]))
       ),
       sampled AS (
         SELECT *,
                ROW_NUMBER() OVER (PARTITION BY document_id ORDER BY chunk_index ASC) AS doc_sample_rank,
                CASE
                  WHEN rn <= 2 THEN 0
                  ELSE 1
                END AS priority_tier
         FROM ranked
         WHERE rn <= 2
            OR doc_total <= 8
            OR ((rn - 1) % GREATEST(1, FLOOR(doc_total / 8.0)::int)) = 0
            OR rn = doc_total
       )
       SELECT *
       FROM sampled
       ORDER BY doc_sample_rank ASC, priority_tier ASC, upload_date DESC, chunk_index ASC
       LIMIT $4::int`,
      [userId, notebookId, safeDocIds.length > 0 ? safeDocIds : null, safeMax]
    );

    return res.rows.map(mapChunkRow);
  }

  async deleteVectorsByDocumentId(documentId: string, userId?: string): Promise<number> {
    if (!isValidEntityId(documentId)) return 0;
    const res = userId
      ? await pgQuery(`DELETE FROM public.vector_embeddings WHERE document_id = $1 AND user_id = $2`, [
          documentId,
          userId,
        ])
      : await pgQuery(`DELETE FROM public.vector_embeddings WHERE document_id = $1`, [documentId]);
    return res.rowCount || 0;
  }

  async getVectorCountForUser(userId: string): Promise<number> {
    if (!isValidEntityId(userId)) return 0;
    const res = await pgQuery<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.vector_embeddings WHERE user_id = $1`,
      [userId]
    );
    return Number(res.rows[0]?.count || 0);
  }

  // ============================================================
  // CHAT MESSAGES
  // ============================================================
  async getChatMessages(notebookId: string, userId: string): Promise<ChatMessageRecord[]> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return [];
    const res = await pgQuery(
      `SELECT * FROM public.chat_messages
       WHERE notebook_id = $1 AND user_id = $2
       ORDER BY created_at ASC, id ASC`,
      [notebookId, userId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      notebookId: r.notebook_id,
      sender: r.sender,
      text: r.text,
      timestamp: r.timestamp_label,
      sourceReferences: r.source_references || [],
      isGrounded: Boolean(r.is_grounded),
      retrievalScore: Number(r.retrieval_score || 0),
      insufficientInfo: Boolean(r.insufficient_info),
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
    }));
  }

  async saveChatMessage(msg: ChatMessageRecord): Promise<ChatMessageRecord> {
    if (!isValidEntityId(msg.id) || !isValidEntityId(msg.userId) || !isValidEntityId(msg.notebookId)) {
      throw new Error('Valid chat message ID, userId, and notebookId are required.');
    }

    const existing = await pgQuery<{ user_id: string; notebook_id: string }>(
      `SELECT user_id, notebook_id FROM public.chat_messages WHERE id = $1 LIMIT 1`,
      [msg.id]
    );
    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      if (row.user_id !== msg.userId || row.notebook_id !== msg.notebookId) {
        throw new Error('Chat message ownership mismatch.');
      }
    }

    let parsedCreatedAt: string | null = null;
    if (typeof msg.createdAt === 'string' && msg.createdAt.trim()) {
      const parsedMs = Date.parse(msg.createdAt);
      if (!Number.isNaN(parsedMs)) {
        parsedCreatedAt = new Date(parsedMs).toISOString();
      }
    }

    const res = await pgQuery(
      `INSERT INTO public.chat_messages (
         id, user_id, notebook_id, sender, text, timestamp_label,
         source_references, is_grounded, retrieval_score, insufficient_info, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, COALESCE($11::timestamptz, NOW()))
       ON CONFLICT (id) DO UPDATE SET
         text = EXCLUDED.text,
         timestamp_label = EXCLUDED.timestamp_label,
         source_references = EXCLUDED.source_references,
         is_grounded = EXCLUDED.is_grounded,
         retrieval_score = EXCLUDED.retrieval_score,
         insufficient_info = EXCLUDED.insufficient_info
       WHERE public.chat_messages.user_id = EXCLUDED.user_id
         AND public.chat_messages.notebook_id = EXCLUDED.notebook_id
       RETURNING *`,
      [
        msg.id,
        msg.userId,
        msg.notebookId,
        msg.sender,
        msg.text,
        msg.timestamp || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        JSON.stringify(msg.sourceReferences || []),
        Boolean(msg.isGrounded),
        msg.retrievalScore || 0,
        Boolean(msg.insufficientInfo),
        parsedCreatedAt,
      ]
    );
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      notebookId: r.notebook_id,
      sender: r.sender,
      text: r.text,
      timestamp: r.timestamp_label,
      sourceReferences: r.source_references || [],
      isGrounded: Boolean(r.is_grounded),
      retrievalScore: Number(r.retrieval_score || 0),
      insufficientInfo: Boolean(r.insufficient_info),
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
    };
  }

  async clearChatMessages(notebookId: string, userId: string): Promise<void> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return;
    await pgQuery(`DELETE FROM public.chat_messages WHERE notebook_id = $1 AND user_id = $2`, [
      notebookId,
      userId,
    ]);
  }

  // ============================================================
  // SUMMARIES
  // ============================================================
  async saveDocumentSummary(summary: DocumentSummaryRecord): Promise<DocumentSummaryRecord> {
    const docId = summary.documentId;
    if (!isValidEntityId(docId) || !isValidEntityId(summary.notebookId) || !isValidEntityId(summary.userId)) {
      throw new Error('Valid documentId, notebookId, and userId are required.');
    }

    const res = await pgQuery(
      `INSERT INTO public.document_summaries (
         document_id, user_id, notebook_id, original_file_name, summary,
         page_count, file_size, source_chunk_count, generated_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (document_id) DO UPDATE SET
         summary = EXCLUDED.summary,
         page_count = EXCLUDED.page_count,
         file_size = EXCLUDED.file_size,
         source_chunk_count = EXCLUDED.source_chunk_count,
         generated_at = EXCLUDED.generated_at,
         updated_at = NOW()
       RETURNING *`,
      [
        docId,
        summary.userId,
        summary.notebookId,
        summary.originalFileName,
        summary.summary,
        summary.pageCount || 1,
        summary.fileSize || null,
        summary.sourceChunkCount || 0,
        summary.generatedAt,
      ]
    );
    const r = res.rows[0];
    return {
      documentId: r.document_id,
      userId: r.user_id,
      notebookId: r.notebook_id,
      originalFileName: r.original_file_name,
      summary: r.summary,
      pageCount: Number(r.page_count || 1),
      fileSize: r.file_size || undefined,
      generatedAt: r.generated_at,
      sourceChunkCount: Number(r.source_chunk_count || 0),
    };
  }

  async getDocumentSummary(documentId: string, userId?: string): Promise<DocumentSummaryRecord | undefined> {
    if (!isValidEntityId(documentId)) return undefined;
    const res = userId
      ? await pgQuery(`SELECT * FROM public.document_summaries WHERE document_id = $1 AND user_id = $2 LIMIT 1`, [
          documentId,
          userId,
        ])
      : await pgQuery(`SELECT * FROM public.document_summaries WHERE document_id = $1 LIMIT 1`, [documentId]);
    if (!res.rows[0]) return undefined;
    const r = res.rows[0];
    return {
      documentId: r.document_id,
      userId: r.user_id,
      notebookId: r.notebook_id,
      originalFileName: r.original_file_name,
      summary: r.summary,
      pageCount: Number(r.page_count || 1),
      fileSize: r.file_size || undefined,
      generatedAt: r.generated_at,
      sourceChunkCount: Number(r.source_chunk_count || 0),
    };
  }

  async getAllDocumentSummaries(notebookId: string, userId: string): Promise<DocumentSummaryRecord[]> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return [];
    const res = await pgQuery(
      `SELECT * FROM public.document_summaries WHERE notebook_id = $1 AND user_id = $2`,
      [notebookId, userId]
    );
    return res.rows.map((r) => ({
      documentId: r.document_id,
      userId: r.user_id,
      notebookId: r.notebook_id,
      originalFileName: r.original_file_name,
      summary: r.summary,
      pageCount: Number(r.page_count || 1),
      fileSize: r.file_size || undefined,
      generatedAt: r.generated_at,
      sourceChunkCount: Number(r.source_chunk_count || 0),
    }));
  }

  async saveChatSummary(summary: ChatSummaryRecord): Promise<ChatSummaryRecord> {
    if (!isValidEntityId(summary.notebookId) || !isValidEntityId(summary.userId)) {
      throw new Error('Valid notebookId and userId are required.');
    }

    const res = await pgQuery(
      `INSERT INTO public.chat_summaries (
         notebook_id, user_id, summary, generated_at, message_count, last_message_id, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (notebook_id) DO UPDATE SET
         summary = EXCLUDED.summary,
         generated_at = EXCLUDED.generated_at,
         message_count = EXCLUDED.message_count,
         last_message_id = EXCLUDED.last_message_id,
         updated_at = NOW()
       RETURNING *`,
      [
        summary.notebookId,
        summary.userId,
        summary.summary,
        summary.generatedAt,
        summary.messageCount || 0,
        summary.lastMessageId || null,
      ]
    );
    const r = res.rows[0];
    return {
      notebookId: r.notebook_id,
      userId: r.user_id,
      summary: r.summary,
      generatedAt: r.generated_at,
      messageCount: Number(r.message_count || 0),
      lastMessageId: r.last_message_id || undefined,
    };
  }

  async getChatSummary(notebookId: string, userId: string): Promise<ChatSummaryRecord | undefined> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return undefined;
    const res = await pgQuery(
      `SELECT * FROM public.chat_summaries WHERE notebook_id = $1 AND user_id = $2 LIMIT 1`,
      [notebookId, userId]
    );
    if (!res.rows[0]) return undefined;
    const r = res.rows[0];
    return {
      notebookId: r.notebook_id,
      userId: r.user_id,
      summary: r.summary,
      generatedAt: r.generated_at,
      messageCount: Number(r.message_count || 0),
      lastMessageId: r.last_message_id || undefined,
    };
  }

  async clearChatSummary(notebookId: string, userId: string): Promise<boolean> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return false;
    const res = await pgQuery(`DELETE FROM public.chat_summaries WHERE notebook_id = $1 AND user_id = $2`, [
      notebookId,
      userId,
    ]);
    return (res.rowCount || 0) > 0;
  }

  // ============================================================
  // EXAM RESULTS & RECENT ACTIVITY
  // ============================================================
  async saveExamResult(exam: ExamResultRecord): Promise<ExamResultRecord> {
    return withTransaction(async (client: PoolClient) => {
      await client.query(
        `INSERT INTO public.exam_results (
           id, user_id, notebook_id, notebook_title,
           total_questions, correct_count, incorrect_count, skipped_count,
           percentage, time_taken_seconds, topic_performance, strong_topics,
           weak_topics, recommendation, review_questions
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15::jsonb)`,
        [
          exam.examId,
          exam.userId,
          exam.notebookId,
          exam.notebookTitle,
          exam.totalQuestions,
          exam.correctCount,
          exam.incorrectCount,
          exam.skippedCount,
          exam.percentage,
          exam.timeTakenSeconds,
          JSON.stringify(exam.topicPerformance || []),
          JSON.stringify(exam.strongTopics || []),
          JSON.stringify(exam.weakTopics || []),
          exam.recommendation || '',
          JSON.stringify(exam.reviewQuestions || []),
        ]
      );

      await client.query(
        `UPDATE public.notebooks
         SET progress = LEAST(100, GREATEST(progress, $3)),
             last_studied = 'Just now',
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2`,
        [exam.notebookId, exam.userId, exam.percentage]
      );

      return exam;
    });
  }

  async getExamResults(userId: string): Promise<ExamResultRecord[]> {
    if (!isValidEntityId(userId)) return [];
    const res = await pgQuery(
      `SELECT * FROM public.exam_results WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    return res.rows.map((r) => ({
      examId: r.id,
      userId: r.user_id,
      notebookId: r.notebook_id,
      notebookTitle: r.notebook_title,
      totalQuestions: Number(r.total_questions),
      correctCount: Number(r.correct_count),
      incorrectCount: Number(r.incorrect_count),
      skippedCount: Number(r.skipped_count),
      percentage: Number(r.percentage),
      timeTakenSeconds: Number(r.time_taken_seconds),
      topicPerformance: r.topic_performance || [],
      strongTopics: r.strong_topics || [],
      weakTopics: r.weak_topics || [],
      recommendation: r.recommendation || '',
      reviewQuestions: r.review_questions || [],
      createdAt: r.created_at,
    }));
  }

  async addActivity(item: RecentActivityRecord): Promise<RecentActivityRecord> {
    const id = item.id || `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const res = await pgQuery(
      `INSERT INTO public.recent_activity (id, user_id, type, title, subtitle, timestamp_label, score, notebook_title)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        id,
        item.userId,
        item.type,
        item.title,
        item.subtitle,
        item.timestamp || 'Just now',
        item.score || null,
        item.notebookTitle || 'Workspace',
      ]
    );
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      type: r.type,
      title: r.title,
      subtitle: r.subtitle,
      timestamp: r.timestamp_label,
      score: r.score || undefined,
      notebookTitle: r.notebook_title,
      createdAt: r.created_at,
    };
  }

  async getRecentActivity(userId: string, limit: number = 25): Promise<RecentActivityRecord[]> {
    if (!isValidEntityId(userId)) return [];
    const res = await pgQuery(
      `SELECT * FROM public.recent_activity WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, Math.max(1, Math.min(limit, 100))]
    );
    return res.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      type: r.type,
      title: r.title,
      subtitle: r.subtitle,
      timestamp: formatRelativeTimestamp(r.created_at, r.timestamp_label || 'Just now'),
      score: r.score || undefined,
      notebookTitle: r.notebook_title,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
    }));
  }

  async clearRecentActivity(userId: string): Promise<void> {
    if (!isValidEntityId(userId)) return;
    await pgQuery(`DELETE FROM public.recent_activity WHERE user_id = $1`, [userId]);
  }

  // ============================================================
  // LEARNING ANALYTICS (PHASE 5 - 100% DATABASE DERIVED)
  // ============================================================
  async getAnalyticsOverview(
    userId: string,
    options?: { notebookId?: string; days?: 7 | 14 | 30 }
  ): Promise<AnalyticsSummaryResponse | null> {
    if (!isValidEntityId(userId)) return null;
    const cleanUserId = userId.trim();
    const cleanNotebookId =
      options?.notebookId && isValidEntityId(options.notebookId) ? options.notebookId.trim() : null;
    const days: 7 | 14 | 30 = options?.days === 7 || options?.days === 14 ? options.days : 30;

    let filterNotebookTitle: string | null = null;
    if (cleanNotebookId) {
      const targetNb = await this.getNotebook(cleanNotebookId, cleanUserId);
      if (!targetNb) return null;
      filterNotebookTitle = targetNb.title;
    }

    const [nbRes, docsAggRes, qsetsRes, chatAggRes, examsRes, activityTrendRes] = await Promise.all([
      pgQuery<{
        id: string;
        title: string;
        code: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT id, title, code, created_at, updated_at
         FROM public.notebooks
         WHERE user_id = $1::uuid
           AND ($2::text IS NULL OR id = $2::text)
         ORDER BY created_at DESC`,
        [cleanUserId, cleanNotebookId]
      ),
      pgQuery<{
        notebook_id: string;
        total_documents: number;
        completed_documents: number;
        failed_documents: number;
        processing_documents: number;
        latest_upload_at: Date | string | null;
      }>(
        `SELECT
           notebook_id,
           COUNT(*)::int AS total_documents,
           COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_documents,
           COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_documents,
           COUNT(*) FILTER (WHERE status NOT IN ('COMPLETED', 'FAILED'))::int AS processing_documents,
           MAX(upload_date) AS latest_upload_at
         FROM public.documents
         WHERE user_id = $1::uuid
           AND ($2::text IS NULL OR notebook_id = $2::text)
         GROUP BY notebook_id`,
        [cleanUserId, cleanNotebookId]
      ),
      pgQuery<{
        id: string;
        notebook_id: string;
        question_type: string;
        difficulty: string;
        question_count: number;
        questions: any;
        created_at: Date | string;
      }>(
        `SELECT id, notebook_id, question_type, difficulty, question_count, questions, created_at
         FROM public.question_sets
         WHERE user_id = $1::uuid
           AND ($2::text IS NULL OR notebook_id = $2::text)
         ORDER BY created_at DESC`,
        [cleanUserId, cleanNotebookId]
      ),
      pgQuery<{
        notebook_id: string;
        chat_message_count: number;
        latest_chat_at: Date | string | null;
      }>(
        `SELECT
           notebook_id,
           COUNT(*)::int AS chat_message_count,
           MAX(created_at) AS latest_chat_at
         FROM public.chat_messages
         WHERE user_id = $1::uuid
           AND ($2::text IS NULL OR notebook_id = $2::text)
         GROUP BY notebook_id`,
        [cleanUserId, cleanNotebookId]
      ),
      pgQuery<{
        id: string;
        notebook_id: string;
        notebook_title: string;
        total_questions: number;
        correct_count: number;
        incorrect_count: number;
        skipped_count: number;
        percentage: number;
        time_taken_seconds: number;
        topic_performance: any;
        created_at: Date | string;
      }>(
        `SELECT
           id,
           notebook_id,
           notebook_title,
           total_questions,
           correct_count,
           incorrect_count,
           skipped_count,
           percentage,
           time_taken_seconds,
           topic_performance,
           created_at
         FROM public.exam_results
         WHERE user_id = $1::uuid
           AND ($2::text IS NULL OR notebook_id = $2::text)
         ORDER BY created_at ASC, id ASC`,
        [cleanUserId, cleanNotebookId]
      ),
      pgQuery<{
        date: string;
        total_count: number;
        exams_count: number;
        documents_count: number;
        question_sets_count: number;
        chat_messages_count: number;
      }>(
        `WITH bounds AS (
           SELECT
             (NOW() AT TIME ZONE 'UTC')::date - ($3::int - 1) AS start_date,
             (NOW() AT TIME ZONE 'UTC')::date AS end_date
         ),
         series AS (
           SELECT generate_series(bounds.start_date, bounds.end_date, INTERVAL '1 day')::date AS day
           FROM bounds
         ),
         daily_events AS (
           SELECT (created_at AT TIME ZONE 'UTC')::date AS day, 'exam'::text AS kind
           FROM public.exam_results, bounds
           WHERE user_id = $1::uuid
             AND ($2::text IS NULL OR notebook_id = $2::text)
             AND (created_at AT TIME ZONE 'UTC')::date BETWEEN bounds.start_date AND bounds.end_date
           UNION ALL
           SELECT (upload_date AT TIME ZONE 'UTC')::date AS day, 'document'::text AS kind
           FROM public.documents, bounds
           WHERE user_id = $1::uuid
             AND ($2::text IS NULL OR notebook_id = $2::text)
             AND (upload_date AT TIME ZONE 'UTC')::date BETWEEN bounds.start_date AND bounds.end_date
           UNION ALL
           SELECT (created_at AT TIME ZONE 'UTC')::date AS day, 'question_set'::text AS kind
           FROM public.question_sets, bounds
           WHERE user_id = $1::uuid
             AND ($2::text IS NULL OR notebook_id = $2::text)
             AND (created_at AT TIME ZONE 'UTC')::date BETWEEN bounds.start_date AND bounds.end_date
           UNION ALL
           SELECT (created_at AT TIME ZONE 'UTC')::date AS day, 'chat'::text AS kind
           FROM public.chat_messages, bounds
           WHERE user_id = $1::uuid
             AND ($2::text IS NULL OR notebook_id = $2::text)
             AND (created_at AT TIME ZONE 'UTC')::date BETWEEN bounds.start_date AND bounds.end_date
         ),
         has_any AS (
           SELECT COUNT(*)::int AS cnt FROM daily_events
         ),
         agg AS (
           SELECT
             day,
             COUNT(*) FILTER (WHERE kind = 'exam')::int AS exams_count,
             COUNT(*) FILTER (WHERE kind = 'document')::int AS documents_count,
             COUNT(*) FILTER (WHERE kind = 'question_set')::int AS question_sets_count,
             COUNT(*) FILTER (WHERE kind = 'chat')::int AS chat_messages_count,
             COUNT(*)::int AS total_count
           FROM daily_events
           GROUP BY day
         )
         SELECT
           TO_CHAR(s.day, 'YYYY-MM-DD') AS date,
           COALESCE(a.total_count, 0)::int AS total_count,
           COALESCE(a.exams_count, 0)::int AS exams_count,
           COALESCE(a.documents_count, 0)::int AS documents_count,
           COALESCE(a.question_sets_count, 0)::int AS question_sets_count,
           COALESCE(a.chat_messages_count, 0)::int AS chat_messages_count
         FROM series s
         CROSS JOIN has_any h
         LEFT JOIN agg a ON a.day = s.day
         WHERE h.cnt > 0
         ORDER BY s.day ASC`,
        [cleanUserId, cleanNotebookId, days]
      ),
    ]);

    const docStatsByNotebook = new Map<
      string,
      {
        totalDocuments: number;
        completedDocuments: number;
        failedDocuments: number;
        processingDocuments: number;
        latestUploadAt: string | null;
      }
    >();
    let totalDocuments = 0;
    let completedDocuments = 0;
    let failedDocuments = 0;
    let processingDocuments = 0;

    for (const row of docsAggRes.rows) {
      const total = Number(row.total_documents || 0);
      const completed = Number(row.completed_documents || 0);
      const failed = Number(row.failed_documents || 0);
      const processing = Number(row.processing_documents || 0);
      totalDocuments += total;
      completedDocuments += completed;
      failedDocuments += failed;
      processingDocuments += processing;
      docStatsByNotebook.set(row.notebook_id, {
        totalDocuments: total,
        completedDocuments: completed,
        failedDocuments: failed,
        processingDocuments: processing,
        latestUploadAt: row.latest_upload_at ? new Date(row.latest_upload_at).toISOString() : null,
      });
    }

    const byType: Record<string, number> = {};
    const byDifficulty: Record<string, number> = {};
    let totalQuestionsInSavedSets = 0;
    const qsetsByNotebook = new Map<
      string,
      { savedQuestionSetCount: number; savedQuestionCount: number; latestCreatedAt: string | null }
    >();

    for (const row of qsetsRes.rows) {
      const questionsArray = Array.isArray(row.questions) ? row.questions : [];
      const rowQuestionCount =
        questionsArray.length > 0 ? questionsArray.length : Math.max(0, Number(row.question_count || 0));
      totalQuestionsInSavedSets += rowQuestionCount;

      if (questionsArray.length > 0) {
        for (const q of questionsArray) {
          const qType =
            typeof q?.type === 'string' && q.type.trim() ? q.type.trim() : String(row.question_type || 'mcq');
          const qDiff =
            typeof q?.difficulty === 'string' && q.difficulty.trim()
              ? q.difficulty.trim()
              : String(row.difficulty || 'medium');
          byType[qType] = (byType[qType] || 0) + 1;
          byDifficulty[qDiff] = (byDifficulty[qDiff] || 0) + 1;
        }
      } else if (rowQuestionCount > 0) {
        const qType = String(row.question_type || 'mcq');
        const qDiff = String(row.difficulty || 'medium');
        byType[qType] = (byType[qType] || 0) + rowQuestionCount;
        byDifficulty[qDiff] = (byDifficulty[qDiff] || 0) + rowQuestionCount;
      }

      const prev = qsetsByNotebook.get(row.notebook_id) || {
        savedQuestionSetCount: 0,
        savedQuestionCount: 0,
        latestCreatedAt: null,
      };
      const rowCreatedIso = row.created_at ? new Date(row.created_at).toISOString() : null;
      qsetsByNotebook.set(row.notebook_id, {
        savedQuestionSetCount: prev.savedQuestionSetCount + 1,
        savedQuestionCount: prev.savedQuestionCount + rowQuestionCount,
        latestCreatedAt:
          prev.latestCreatedAt && rowCreatedIso
            ? prev.latestCreatedAt > rowCreatedIso
              ? prev.latestCreatedAt
              : rowCreatedIso
            : prev.latestCreatedAt || rowCreatedIso,
      });
    }

    const questionBank: QuestionBankStats = {
      savedSetCount: qsetsRes.rows.length,
      totalSavedQuestions: totalQuestionsInSavedSets,
      byType,
      byDifficulty,
    };

    const chatByNotebook = new Map<string, { chatMessageCount: number; latestChatAt: string | null }>();
    for (const row of chatAggRes.rows) {
      chatByNotebook.set(row.notebook_id, {
        chatMessageCount: Number(row.chat_message_count || 0),
        latestChatAt: row.latest_chat_at ? new Date(row.latest_chat_at).toISOString() : null,
      });
    }

    const scoreProgression: ScoreTrendPoint[] = [];
    const examsByNotebook = new Map<
      string,
      { examCount: number; sumPercentage: number; highestScore: number | null; latestExamAt: string | null }
    >();
    const topicAccumulator = new Map<
      string,
      {
        topic: string;
        correctCount: number;
        totalQuestions: number;
        examIds: Set<string>;
        notebookIds: Set<string>;
        notebookTitles: Set<string>;
      }
    >();

    let totalCorrectAnswers = 0;
    let totalIncorrectAnswers = 0;
    let totalSkippedQuestions = 0;
    let totalExamTimeSeconds = 0;
    let scoreSum = 0;
    let highestExamScore: number | null = null;
    let lowestExamScore: number | null = null;

    for (const row of examsRes.rows) {
      const correct = Math.max(0, Number(row.correct_count || 0));
      const incorrect = Math.max(0, Number(row.incorrect_count || 0));
      const skipped = Math.max(0, Number(row.skipped_count || 0));
      const totalQ = Math.max(0, Number(row.total_questions || 0));
      const pct = Math.max(0, Math.min(100, Number(row.percentage || 0)));
      const timeSec = Math.max(0, Number(row.time_taken_seconds || 0));
      const createdAtIso = row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString();

      totalCorrectAnswers += correct;
      totalIncorrectAnswers += incorrect;
      totalSkippedQuestions += skipped;
      totalExamTimeSeconds += timeSec;
      scoreSum += pct;
      highestExamScore = highestExamScore === null ? pct : Math.max(highestExamScore, pct);
      lowestExamScore = lowestExamScore === null ? pct : Math.min(lowestExamScore, pct);

      scoreProgression.push({
        examId: row.id,
        date: createdAtIso.slice(0, 10),
        createdAt: createdAtIso,
        notebookId: row.notebook_id,
        notebookTitle: row.notebook_title,
        score: pct,
        correctCount: correct,
        incorrectCount: incorrect,
        skippedCount: skipped,
        totalQuestions: totalQ,
        timeTakenSeconds: timeSec,
      });

      const nbExam = examsByNotebook.get(row.notebook_id) || {
        examCount: 0,
        sumPercentage: 0,
        highestScore: null,
        latestExamAt: null,
      };
      nbExam.examCount += 1;
      nbExam.sumPercentage += pct;
      nbExam.highestScore = nbExam.highestScore === null ? pct : Math.max(nbExam.highestScore, pct);
      nbExam.latestExamAt =
        nbExam.latestExamAt && nbExam.latestExamAt > createdAtIso ? nbExam.latestExamAt : createdAtIso;
      examsByNotebook.set(row.notebook_id, nbExam);

      if (Array.isArray(row.topic_performance)) {
        for (const tp of row.topic_performance) {
          if (!tp || typeof tp !== 'object') continue;
          const rawTopic = typeof tp.topic === 'string' ? tp.topic.trim() : '';
          if (!rawTopic) continue;
          const tpTotal = Number(tp.total);
          const tpScore = Number(tp.score);
          if (!Number.isFinite(tpTotal) || tpTotal <= 0 || !Number.isFinite(tpScore) || tpScore < 0) {
            continue;
          }
          const safeScore = Math.min(tpScore, tpTotal);
          const key = rawTopic.toLowerCase();
          const existing = topicAccumulator.get(key) || {
            topic: rawTopic,
            correctCount: 0,
            totalQuestions: 0,
            examIds: new Set<string>(),
            notebookIds: new Set<string>(),
            notebookTitles: new Set<string>(),
          };
          existing.correctCount += safeScore;
          existing.totalQuestions += tpTotal;
          existing.examIds.add(row.id);
          if (row.notebook_id) existing.notebookIds.add(row.notebook_id);
          if (row.notebook_title) existing.notebookTitles.add(row.notebook_title);
          topicAccumulator.set(key, existing);
        }
      }
    }

    const allTopics: TopicMasteryItem[] = Array.from(topicAccumulator.values())
      .map((entry) => {
        const accuracy = Math.round((entry.correctCount / entry.totalQuestions) * 100);
        const status: 'strong' | 'moderate' | 'weak' =
          accuracy >= 75 ? 'strong' : accuracy >= 70 ? 'moderate' : 'weak';
        return {
          topic: entry.topic,
          correctCount: Math.round(entry.correctCount),
          totalQuestions: Math.round(entry.totalQuestions),
          accuracy,
          examCount: entry.examIds.size,
          status,
          notebookIds: Array.from(entry.notebookIds),
          notebookTitles: Array.from(entry.notebookTitles),
        };
      })
      .sort((a, b) => b.accuracy - a.accuracy || b.totalQuestions - a.totalQuestions || a.topic.localeCompare(b.topic));

    const strongTopics = allTopics.filter((t) => t.status === 'strong');
    const moderateTopics = allTopics.filter((t) => t.status === 'moderate');
    const weakTopics = [...allTopics.filter((t) => t.status === 'weak')].sort(
      (a, b) => a.accuracy - b.accuracy || b.totalQuestions - a.totalQuestions || a.topic.localeCompare(b.topic)
    );

    const activityTrend: ActivityTrendPoint[] = activityTrendRes.rows.map((r) => ({
      date: r.date,
      totalCount: Number(r.total_count || 0),
      examsCount: Number(r.exams_count || 0),
      documentsCount: Number(r.documents_count || 0),
      questionSetsCount: Number(r.question_sets_count || 0),
      chatMessagesCount: Number(r.chat_messages_count || 0),
    }));

    const notebooks: NotebookAnalyticsItem[] = nbRes.rows.map((nb) => {
      const docStats = docStatsByNotebook.get(nb.id) || {
        totalDocuments: 0,
        completedDocuments: 0,
        failedDocuments: 0,
        processingDocuments: 0,
        latestUploadAt: null,
      };
      const qsetStats = qsetsByNotebook.get(nb.id) || {
        savedQuestionSetCount: 0,
        savedQuestionCount: 0,
        latestCreatedAt: null,
      };
      const chatStats = chatByNotebook.get(nb.id) || {
        chatMessageCount: 0,
        latestChatAt: null,
      };
      const examStats = examsByNotebook.get(nb.id) || {
        examCount: 0,
        sumPercentage: 0,
        highestScore: null,
        latestExamAt: null,
      };

      const timestamps = [
        nb.updated_at ? new Date(nb.updated_at).toISOString() : null,
        nb.created_at ? new Date(nb.created_at).toISOString() : null,
        docStats.latestUploadAt,
        qsetStats.latestCreatedAt,
        chatStats.latestChatAt,
        examStats.latestExamAt,
      ].filter((t): t is string => Boolean(t));

      const latestActivityAt = timestamps.length > 0 ? timestamps.sort().at(-1) || null : null;

      return {
        notebookId: nb.id,
        title: nb.title,
        code: nb.code || '',
        totalDocuments: docStats.totalDocuments,
        completedDocuments: docStats.completedDocuments,
        failedDocuments: docStats.failedDocuments,
        processingDocuments: docStats.processingDocuments,
        savedQuestionSetCount: qsetStats.savedQuestionSetCount,
        savedQuestionCount: qsetStats.savedQuestionCount,
        chatMessageCount: chatStats.chatMessageCount,
        examCount: examStats.examCount,
        averageScore:
          examStats.examCount > 0 ? Math.round(examStats.sumPercentage / examStats.examCount) : null,
        highestScore: examStats.highestScore,
        latestActivityAt,
      };
    });

    const totalExamsAttempted = examsRes.rows.length;
    const overview: AnalyticsOverviewStats = {
      totalNotebooks: nbRes.rows.length,
      totalDocuments,
      completedDocuments,
      failedDocuments,
      processingDocuments,
      totalSavedQuestionSets: qsetsRes.rows.length,
      totalQuestionsInSavedSets,
      totalExamsAttempted,
      averageExamScore: totalExamsAttempted > 0 ? Math.round(scoreSum / totalExamsAttempted) : null,
      highestExamScore,
      lowestExamScore,
      totalQuestionsAnswered: totalCorrectAnswers + totalIncorrectAnswers,
      totalCorrectAnswers,
      totalIncorrectAnswers,
      totalSkippedQuestions,
      totalExamTimeSeconds,
    };

    return {
      filters: {
        notebookId: cleanNotebookId,
        notebookTitle: filterNotebookTitle,
        days,
      },
      overview,
      questionBank,
      scoreProgression,
      topicMastery: {
        all: allTopics,
        strong: strongTopics,
        moderate: moderateTopics,
        weak: weakTopics,
      },
      activityTrend,
      notebooks,
      generatedAt: new Date().toISOString(),
    };
  }

  // ============================================================
  // QUESTION SETS (PHASE 4 PERSISTENT LIBRARY)
  // ============================================================
  private mapQuestionSetRow(row: any): QuestionSetRecord {
    return {
      id: row.id,
      userId: row.user_id,
      notebookId: row.notebook_id,
      title: row.title,
      sourceDocumentIds: Array.isArray(row.source_document_ids) ? row.source_document_ids : [],
      sourceDocumentNames: Array.isArray(row.source_document_names) ? row.source_document_names : [],
      topic: row.topic || 'All Topics',
      questionType: row.question_type,
      difficulty: row.difficulty,
      includeAnswers: Boolean(row.include_answers),
      questionCount: Number(row.question_count || 0),
      questions: Array.isArray(row.questions) ? row.questions : [],
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
    };
  }

  async createQuestionSet(
    input: Omit<QuestionSetRecord, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<QuestionSetRecord> {
    if (!isValidEntityId(input.userId) || !isValidEntityId(input.notebookId)) {
      throw new Error('Valid userId and notebookId are required to save question sets.');
    }

    const id =
      input.id && isValidEntityId(input.id)
        ? input.id.trim()
        : `qset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    return withTransaction(async (client: PoolClient) => {
      const nbCheck = await client.query(
        `SELECT id FROM public.notebooks WHERE id = $1 AND user_id = $2 LIMIT 1`,
        [input.notebookId.trim(), input.userId.trim()]
      );
      if (!nbCheck.rows[0]) {
        throw new Error('Notebook not found or not owned by user.');
      }

      const sourceDocIds = Array.from(
        new Set((input.sourceDocumentIds || []).filter(isValidEntityId).map((d) => d.trim()))
      );
      let verifiedDocIds: string[] = [];
      let verifiedDocNames: string[] = Array.isArray(input.sourceDocumentNames)
        ? input.sourceDocumentNames.map((n) => String(n || '').trim()).filter(Boolean)
        : [];

      if (sourceDocIds.length > 0) {
        const docsCheck = await client.query<{ id: string; original_file_name: string }>(
          `SELECT id, original_file_name
           FROM public.documents
           WHERE user_id = $1::uuid
             AND notebook_id = $2::text
             AND id = ANY($3::text[])`,
          [input.userId.trim(), input.notebookId.trim(), sourceDocIds]
        );
        if (docsCheck.rows.length !== sourceDocIds.length) {
          throw new Error('One or more source documents do not belong to the user or notebook.');
        }
        verifiedDocIds = docsCheck.rows.map((r) => r.id);
        if (verifiedDocNames.length === 0) {
          verifiedDocNames = docsCheck.rows.map((r) => r.original_file_name);
        }
      }

      const questionsArray = Array.isArray(input.questions) ? input.questions : [];
      const res = await client.query(
        `INSERT INTO public.question_sets (
           id, user_id, notebook_id, title,
           source_document_ids, source_document_names, topic,
           question_type, difficulty, include_answers, question_count, questions
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12::jsonb)
         RETURNING *`,
        [
          id,
          input.userId.trim(),
          input.notebookId.trim(),
          input.title.trim(),
          JSON.stringify(verifiedDocIds),
          JSON.stringify(verifiedDocNames),
          (input.topic || 'All Topics').trim(),
          input.questionType,
          input.difficulty,
          Boolean(input.includeAnswers),
          questionsArray.length,
          JSON.stringify(questionsArray),
        ]
      );

      return this.mapQuestionSetRow(res.rows[0]);
    });
  }

  async getQuestionSetsByNotebook(notebookId: string, userId: string): Promise<QuestionSetRecord[]> {
    if (!isValidEntityId(notebookId) || !isValidEntityId(userId)) return [];
    const res = await pgQuery(
      `SELECT qs.*
       FROM public.question_sets qs
       INNER JOIN public.notebooks nb ON nb.id = qs.notebook_id
       WHERE qs.notebook_id = $1
         AND qs.user_id = $2
         AND nb.user_id = $2
       ORDER BY qs.created_at DESC`,
      [notebookId.trim(), userId.trim()]
    );
    return res.rows.map((r) => this.mapQuestionSetRow(r));
  }

  async getQuestionSetById(setId: string, userId: string): Promise<QuestionSetRecord | null> {
    if (!isValidEntityId(setId) || !isValidEntityId(userId)) return null;
    const res = await pgQuery(
      `SELECT *
       FROM public.question_sets
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [setId.trim(), userId.trim()]
    );
    return res.rows[0] ? this.mapQuestionSetRow(res.rows[0]) : null;
  }

  async updateQuestionSet(
    setId: string,
    userId: string,
    updates: {
      title?: string;
      topic?: string;
      includeAnswers?: boolean;
      questions?: GeneratedQuestionItem[];
    }
  ): Promise<QuestionSetRecord | null> {
    if (!isValidEntityId(setId) || !isValidEntityId(userId)) return null;

    const hasTitle = typeof updates.title === 'string' && updates.title.trim().length > 0;
    const hasTopic = typeof updates.topic === 'string' && updates.topic.trim().length > 0;
    const hasIncludeAnswers = typeof updates.includeAnswers === 'boolean';
    const hasQuestions = Array.isArray(updates.questions);

    if (!hasTitle && !hasTopic && !hasIncludeAnswers && !hasQuestions) {
      return this.getQuestionSetById(setId, userId);
    }

    const res = await pgQuery(
      `UPDATE public.question_sets
       SET
         title = CASE WHEN $3::boolean THEN $4 ELSE title END,
         topic = CASE WHEN $5::boolean THEN $6 ELSE topic END,
         include_answers = CASE WHEN $7::boolean THEN $8 ELSE include_answers END,
         questions = CASE WHEN $9::boolean THEN $10::jsonb ELSE questions END,
         question_count = CASE WHEN $9::boolean THEN $11 ELSE question_count END,
         updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [
        setId.trim(),
        userId.trim(),
        hasTitle,
        hasTitle ? updates.title!.trim() : null,
        hasTopic,
        hasTopic ? updates.topic!.trim() : null,
        hasIncludeAnswers,
        hasIncludeAnswers ? Boolean(updates.includeAnswers) : true,
        hasQuestions,
        hasQuestions ? JSON.stringify(updates.questions) : '[]',
        hasQuestions ? updates.questions!.length : 0,
      ]
    );

    return res.rows[0] ? this.mapQuestionSetRow(res.rows[0]) : null;
  }

  async deleteQuestionSet(setId: string, userId: string): Promise<boolean> {
    if (!isValidEntityId(setId) || !isValidEntityId(userId)) return false;
    const res = await pgQuery(
      `DELETE FROM public.question_sets
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
      [setId.trim(), userId.trim()]
    );
    return (res.rowCount || 0) > 0;
  }

  async clearAllUserData(userId: string): Promise<string[]> {
    if (!isValidEntityId(userId)) return [];
    return withTransaction(async (client: PoolClient) => {
      const docsRes = await client.query<{ storage_path: string }>(
        `SELECT storage_path FROM public.documents WHERE user_id = $1`,
        [userId]
      );
      const storagePaths = docsRes.rows.map((r) => r.storage_path).filter(Boolean);

      await client.query(`DELETE FROM public.recent_activity WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM public.question_sets WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM public.exam_results WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM public.notebooks WHERE user_id = $1`, [userId]);

      return storagePaths;
    });
  }
}

const postgresDb = new PostgresDatabase();

export const db: PostgresDatabase = new Proxy(postgresDb, {
  get(target, prop) {
    const active: any = isLocalInMemoryMode() ? inMemoryDb : target;
    const value = Reflect.get(active, prop, active);
    return typeof value === 'function' ? value.bind(active) : value;
  },
});
