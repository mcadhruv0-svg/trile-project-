import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../config';
import { validateEmbeddingVector } from './supabaseClient';
import {
  ActivityTrendPoint,
  AnalyticsOverviewStats,
  AnalyticsSummaryResponse,
  ChatMessageRecord,
  ChatSummaryRecord,
  DocumentChunk,
  DocumentRecord,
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

function isValidId(value: unknown): value is string {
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

function formatRelTime(raw: Date | string | null | undefined, fallback: string = 'Just now'): string {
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

function hashPassword(password: string, existingSalt?: string): string {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    if (!Number.isFinite(va) || !Number.isFinite(vb)) continue;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 1e-12 ? dot / denom : 0;
}

interface LocalUserRecord {
  profile: UserProfileRecord;
  passwordHash: string;
}

interface StoredVectorEntry {
  chunkId: string;
  documentId: string;
  userId: string;
  notebookId: string;
  embedding: number[];
}

export const DEMO_USER_ID = '00000000-0000-4000-8000-000000000001';
export const DEMO_USER_EMAIL = 'demo@studyai.edu';

class InMemoryDatabase {
  private usersById = new Map<string, LocalUserRecord>();
  private userIdByEmail = new Map<string, string>();
  private sessionsByToken = new Map<string, { userId: string; expiresAt: number }>();

  private notebooks = new Map<string, NotebookRecord>();
  private documents = new Map<string, DocumentRecord>();
  private jobs = new Map<string, ProcessingJobRecord>();
  private chunks = new Map<string, DocumentChunk>();
  private vectors = new Map<string, StoredVectorEntry>();
  private chatMessages = new Map<string, ChatMessageRecord>();
  private documentSummaries = new Map<string, DocumentSummaryRecord>();
  private chatSummaries = new Map<string, ChatSummaryRecord>();
  private examResults = new Map<string, ExamResultRecord>();
  private activities = new Map<string, RecentActivityRecord>();
  private questionSets = new Map<string, QuestionSetRecord>();

  constructor() {
    this.seedDemoData();
  }

  private seedDemoData(): void {
    const now = new Date().toISOString();
    const demoProfile: UserProfileRecord = {
      id: DEMO_USER_ID,
      email: DEMO_USER_EMAIL,
      name: 'Alex Rivera',
      avatar: 'AR',
      degree: 'Master of Computer Applications (MCA)',
      semester: 'Semester II',
      university: 'Department of Computer Science',
      createdAt: now,
      updatedAt: now,
    };

    this.usersById.set(DEMO_USER_ID, {
      profile: demoProfile,
      passwordHash: hashPassword('demo123'),
    });
    this.userIdByEmail.set(DEMO_USER_EMAIL, DEMO_USER_ID);

    const demoNotebookId = 'nb_dbms_demo';
    this.notebooks.set(demoNotebookId, {
      id: demoNotebookId,
      userId: DEMO_USER_ID,
      title: 'Database Management Systems',
      code: 'MCA-201',
      description: 'Relational model, functional dependencies, ACID transactions, and B+ tree indexing.',
      iconName: 'Database',
      accentColor: '#2563EB',
      progress: 40,
      lastStudied: 'Just now',
      createdAt: now,
      updatedAt: now,
    });

    // Best-effort load of sample JSON documents/chunks/summaries/vectors if present
    try {
      const docsPath = path.join(process.cwd(), 'data', 'db', 'documents.json');
      const chunksPath = path.join(process.cwd(), 'data', 'db', 'chunks.json');
      const summariesPath = path.join(process.cwd(), 'data', 'db', 'summaries.json');
      const vectorsPath = path.join(process.cwd(), 'data', 'vectordb', 'vectors.json');

      if (fs.existsSync(docsPath)) {
        const rawDocs = JSON.parse(fs.readFileSync(docsPath, 'utf-8'));
        if (Array.isArray(rawDocs)) {
          for (const d of rawDocs) {
            if (!d?.id) continue;
            this.documents.set(d.id, {
              ...d,
              userId: DEMO_USER_ID,
              notebookId: demoNotebookId,
              storagePath: `legacy/${d.storageFileName || d.id}`,
            });
          }
        }
      }

      if (fs.existsSync(chunksPath)) {
        const rawChunks = JSON.parse(fs.readFileSync(chunksPath, 'utf-8'));
        if (rawChunks && typeof rawChunks === 'object') {
          for (const docChunks of Object.values(rawChunks)) {
            if (!Array.isArray(docChunks)) continue;
            for (const c of docChunks) {
              if (!c?.id) continue;
              this.chunks.set(c.id, {
                ...c,
                userId: DEMO_USER_ID,
                notebookId: demoNotebookId,
              });
            }
          }
        }
      }

      if (fs.existsSync(summariesPath)) {
        const rawSums = JSON.parse(fs.readFileSync(summariesPath, 'utf-8'));
        const docSums = rawSums?.docSummaries;
        if (docSums && typeof docSums === 'object') {
          for (const s of Object.values(docSums) as any[]) {
            if (!s?.documentId) continue;
            this.documentSummaries.set(s.documentId, {
              ...s,
              userId: DEMO_USER_ID,
              notebookId: demoNotebookId,
            });
          }
        }
      }

      if (fs.existsSync(vectorsPath)) {
        const rawVecs = JSON.parse(fs.readFileSync(vectorsPath, 'utf-8'));
        if (Array.isArray(rawVecs)) {
          for (const v of rawVecs) {
            if (!v?.id || !Array.isArray(v.vector)) continue;
            this.vectors.set(v.id, {
              chunkId: v.id,
              documentId: v.documentId,
              userId: DEMO_USER_ID,
              notebookId: demoNotebookId,
              embedding: v.vector,
            });
          }
        }
      }
    } catch (err) {
      console.warn('[InMemoryDB] Optional demo seed load warning:', err);
    }

    this.activities.set('act_seed_1', {
      id: 'act_seed_1',
      userId: DEMO_USER_ID,
      type: 'document',
      title: 'Initialized Database Management Systems workspace',
      subtitle: '3 sample DBMS study units ready for AI Tutor & Exams',
      timestamp: 'Just now',
      notebookTitle: 'Database Management Systems',
      createdAt: now,
    });
  }

  // ============================================================
  // LOCAL AUTHENTICATION HELPERS (USED WHEN SUPABASE IS UNCONFIGURED)
  // ============================================================
  registerLocalUser(input: {
    name: string;
    email: string;
    password: string;
    degree?: string;
    semester?: string;
    university?: string;
  }): { success: true; user: UserProfileRecord; token: string } | { success: false; error: string; alreadyRegistered?: boolean } {
    const email = (input.email || '').trim().toLowerCase();
    const name = (input.name || '').trim();
    const password = input.password || '';

    if (!name || name.length < 2) {
      return { success: false, error: 'Full name must be at least 2 characters.' };
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { success: false, error: 'Please enter a valid email address.' };
    }
    if (!password || password.length < 6) {
      return { success: false, error: 'Password must be at least 6 characters long.' };
    }
    if (this.userIdByEmail.has(email)) {
      return {
        success: false,
        alreadyRegistered: true,
        error: `An account with ${email} is already registered. Please sign in.`,
      };
    }

    const userId = crypto.randomUUID();
    const now = new Date().toISOString();
    const avatar =
      name
        .split(' ')
        .filter(Boolean)
        .map((p) => p[0])
        .join('')
        .slice(0, 2)
        .toUpperCase() || 'ST';

    const profile: UserProfileRecord = {
      id: userId,
      email,
      name,
      avatar,
      degree: (input.degree || '').trim() || 'Master of Computer Applications (MCA)',
      semester: (input.semester || '').trim() || 'Semester II',
      university: (input.university || '').trim() || 'Department of Computer Science',
      createdAt: now,
      updatedAt: now,
    };

    this.usersById.set(userId, {
      profile,
      passwordHash: hashPassword(password),
    });
    this.userIdByEmail.set(email, userId);

    const token = crypto.randomBytes(32).toString('hex');
    this.sessionsByToken.set(token, {
      userId,
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    });

    return { success: true, user: { ...profile }, token };
  }

  authenticateLocalUser(
    emailInput: string,
    password: string
  ): { success: true; user: UserProfileRecord; token: string } | { success: false; error: string } {
    const email = (emailInput || '').trim().toLowerCase();
    const userId = this.userIdByEmail.get(email);
    if (!userId) {
      return { success: false, error: 'Invalid email or password.' };
    }
    const record = this.usersById.get(userId);
    if (!record || !verifyPassword(password || '', record.passwordHash)) {
      return { success: false, error: 'Invalid email or password.' };
    }

    const token = crypto.randomBytes(32).toString('hex');
    this.sessionsByToken.set(token, {
      userId,
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    });

    return { success: true, user: { ...record.profile }, token };
  }

  getUserBySessionToken(token: string): UserProfileRecord | null {
    const sess = this.sessionsByToken.get(token);
    if (!sess) return null;
    if (sess.expiresAt < Date.now()) {
      this.sessionsByToken.delete(token);
      return null;
    }
    const record = this.usersById.get(sess.userId);
    return record ? { ...record.profile } : null;
  }

  deleteLocalSession(token: string): void {
    this.sessionsByToken.delete(token);
  }

  // ============================================================
  // USERS
  // ============================================================
  async getUserProfile(userId: string): Promise<UserProfileRecord | null> {
    if (!isValidId(userId)) return null;
    const rec = this.usersById.get(userId);
    return rec ? { ...rec.profile } : null;
  }

  async updateUserProfile(
    userId: string,
    updates: Partial<Pick<UserProfileRecord, 'name' | 'degree' | 'semester' | 'university' | 'avatar'>>
  ): Promise<UserProfileRecord | null> {
    if (!isValidId(userId)) return null;
    const rec = this.usersById.get(userId);
    if (!rec) return null;

    rec.profile = {
      ...rec.profile,
      ...(updates.name?.trim() ? { name: updates.name.trim() } : {}),
      ...(updates.degree?.trim() ? { degree: updates.degree.trim() } : {}),
      ...(updates.semester?.trim() ? { semester: updates.semester.trim() } : {}),
      ...(updates.university?.trim() ? { university: updates.university.trim() } : {}),
      ...(updates.avatar?.trim() ? { avatar: updates.avatar.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };

    return { ...rec.profile };
  }

  // ============================================================
  // NOTEBOOKS
  // ============================================================
  async getNotebooks(userId: string): Promise<Array<NotebookRecord & { documents: DocumentRecord[]; documentsCount: number }>> {
    if (!isValidId(userId)) return [];
    const userNotebooks = Array.from(this.notebooks.values())
      .filter((n) => n.userId === userId)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const docsByNb = new Map<string, DocumentRecord[]>();
    for (const doc of this.documents.values()) {
      if (doc.userId !== userId) continue;
      const list = docsByNb.get(doc.notebookId) || [];
      list.push({ ...doc });
      docsByNb.set(doc.notebookId, list);
    }

    for (const list of docsByNb.values()) {
      list.sort((a, b) => (b.uploadDate || '').localeCompare(a.uploadDate || ''));
    }

    return userNotebooks.map((nb) => {
      const docs = docsByNb.get(nb.id) || [];
      return {
        ...nb,
        lastStudied: formatRelTime(nb.updatedAt || nb.createdAt, nb.lastStudied || 'Just now'),
        documentsCount: docs.length,
        documents: docs,
      };
    });
  }

  async getNotebook(notebookId: string, userId: string): Promise<NotebookRecord | null> {
    if (!isValidId(notebookId) || !isValidId(userId)) return null;
    const nb = this.notebooks.get(notebookId);
    if (!nb || nb.userId !== userId) return null;
    return {
      ...nb,
      lastStudied: formatRelTime(nb.updatedAt || nb.createdAt, nb.lastStudied || 'Just now'),
    };
  }

  async createNotebook(
    userId: string,
    input: { id?: string; title: string; code?: string; description?: string; iconName?: string; accentColor?: string }
  ): Promise<NotebookRecord> {
    if (!isValidId(userId)) {
      throw new Error('Valid authenticated userId is required.');
    }
    const id = input.id && isValidId(input.id) ? input.id.trim() : `nb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const title = (input.title || '').trim();
    if (!title) {
      throw new Error('Notebook title is required.');
    }
    const now = new Date().toISOString();
    const record: NotebookRecord = {
      id,
      userId,
      title,
      code: (input.code || '').trim(),
      description: (input.description || 'Custom study notebook for course preparation.').trim(),
      iconName: input.iconName || 'BookOpen',
      accentColor: input.accentColor || '#2563EB',
      progress: 0,
      lastStudied: 'Just now',
      createdAt: now,
      updatedAt: now,
    };
    this.notebooks.set(id, record);
    return { ...record };
  }

  async deleteNotebook(notebookId: string, userId: string): Promise<{ deleted: boolean; storagePaths: string[]; title?: string }> {
    if (!isValidId(notebookId) || !isValidId(userId)) {
      return { deleted: false, storagePaths: [] };
    }
    const nb = this.notebooks.get(notebookId);
    if (!nb || nb.userId !== userId) {
      return { deleted: false, storagePaths: [] };
    }

    const storagePaths: string[] = [];
    for (const [docId, doc] of this.documents.entries()) {
      if (doc.notebookId === notebookId && doc.userId === userId) {
        if (doc.storagePath) storagePaths.push(doc.storagePath);
        this.documents.delete(docId);
        this.documentSummaries.delete(docId);
      }
    }
    for (const [k, v] of this.chunks.entries()) {
      if (v.notebookId === notebookId && v.userId === userId) this.chunks.delete(k);
    }
    for (const [k, v] of this.vectors.entries()) {
      if (v.notebookId === notebookId && v.userId === userId) this.vectors.delete(k);
    }
    for (const [k, v] of this.jobs.entries()) {
      if (v.notebookId === notebookId && v.userId === userId) this.jobs.delete(k);
    }
    for (const [k, v] of this.chatMessages.entries()) {
      if (v.notebookId === notebookId && v.userId === userId) this.chatMessages.delete(k);
    }
    this.chatSummaries.delete(`${userId}::${notebookId}`);
    for (const [k, v] of this.examResults.entries()) {
      if (v.notebookId === notebookId && v.userId === userId) this.examResults.delete(k);
    }
    for (const [k, v] of this.questionSets.entries()) {
      if (v.notebookId === notebookId && v.userId === userId) this.questionSets.delete(k);
    }

    this.notebooks.delete(notebookId);
    return { deleted: true, storagePaths, title: nb.title };
  }

  // ============================================================
  // DOCUMENTS & PROCESSING JOBS
  // ============================================================
  async findDuplicateDocument(userId: string, notebookId: string, fileHash: string): Promise<DocumentRecord | null> {
    if (!isValidId(userId) || !isValidId(notebookId) || !fileHash) return null;
    for (const doc of this.documents.values()) {
      if (doc.userId === userId && doc.notebookId === notebookId && doc.fileHash === fileHash) {
        return { ...doc };
      }
    }
    return null;
  }

  async createDocumentWithJob(
    doc: DocumentRecord,
    job: Pick<ProcessingJobRecord, 'id' | 'provider' | 'qstashMessageId'>
  ): Promise<{ document: DocumentRecord; job: ProcessingJobRecord }> {
    if (!isValidId(doc.id) || !isValidId(doc.userId) || !isValidId(doc.notebookId)) {
      throw new Error('Cannot create document without valid IDs.');
    }
    const nb = this.notebooks.get(doc.notebookId.trim());
    if (!nb || nb.userId !== doc.userId.trim()) {
      throw new Error('Selected notebook was not found for your account.');
    }

    const now = new Date().toISOString();
    const createdDoc: DocumentRecord = {
      ...doc,
      id: doc.id.trim(),
      userId: doc.userId.trim(),
      notebookId: doc.notebookId.trim(),
      mimeType: doc.mimeType || 'application/pdf',
      fileSize: doc.fileSize || 0,
      uploadDate: doc.uploadDate || now,
      status: doc.status || 'UPLOADED',
      currentStage: doc.currentStage || 'Document uploaded and queued',
      progress: doc.progress ?? 20,
      message: doc.message || 'Queued for background processing',
      processedPages: doc.processedPages ?? 0,
      totalPages: doc.totalPages ?? 1,
      chunkCount: doc.chunkCount ?? 0,
      error: doc.error ?? null,
    };

    const createdJob: ProcessingJobRecord = {
      id: job.id,
      documentId: createdDoc.id,
      userId: createdDoc.userId,
      notebookId: createdDoc.notebookId,
      status: 'QUEUED',
      provider: job.provider,
      qstashMessageId: job.qstashMessageId || null,
      attempts: 0,
      maxAttempts: 3,
      lastError: null,
      lockedAt: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.documents.set(createdDoc.id, createdDoc);
    this.jobs.set(createdJob.id, createdJob);
    return { document: { ...createdDoc }, job: { ...createdJob } };
  }

  async getDocument(id: string, userId?: string): Promise<DocumentRecord | undefined> {
    if (!isValidId(id)) return undefined;
    const doc = this.documents.get(id);
    if (!doc) return undefined;
    if (userId && doc.userId !== userId) return undefined;
    return { ...doc };
  }

  async getAllDocuments(userId: string, notebookId?: string): Promise<DocumentRecord[]> {
    if (!isValidId(userId)) return [];
    return Array.from(this.documents.values())
      .filter((d) => d.userId === userId && (!notebookId || d.notebookId === notebookId))
      .sort((a, b) => (b.uploadDate || '').localeCompare(a.uploadDate || ''))
      .map((d) => ({ ...d }));
  }

  async updateDocument(id: string, updates: Partial<DocumentRecord>): Promise<DocumentRecord | undefined> {
    if (!isValidId(id)) return undefined;
    const existing = this.documents.get(id);
    if (!existing) return undefined;
    const updated: DocumentRecord = {
      ...existing,
      ...(updates.status !== undefined ? { status: updates.status } : {}),
      ...(updates.currentStage !== undefined ? { currentStage: updates.currentStage } : {}),
      ...(updates.progress !== undefined ? { progress: updates.progress } : {}),
      ...(updates.message !== undefined ? { message: updates.message } : {}),
      ...(updates.processedPages !== undefined ? { processedPages: updates.processedPages } : {}),
      ...(updates.totalPages !== undefined ? { totalPages: updates.totalPages } : {}),
      ...(updates.chunkCount !== undefined ? { chunkCount: updates.chunkCount } : {}),
      ...(updates.error !== undefined ? { error: updates.error } : {}),
      ...(updates.metrics !== undefined ? { metrics: updates.metrics } : {}),
    };
    this.documents.set(id, updated);
    return { ...updated };
  }

  async deleteDocument(id: string, userId: string): Promise<{ deleted: boolean; storagePath?: string; fileName?: string }> {
    if (!isValidId(id) || !isValidId(userId)) return { deleted: false };
    const existing = this.documents.get(id);
    if (!existing || existing.userId !== userId) return { deleted: false };

    this.documents.delete(id);
    this.documentSummaries.delete(id);
    for (const [k, v] of this.chunks.entries()) {
      if (v.documentId === id && v.userId === userId) this.chunks.delete(k);
    }
    for (const [k, v] of this.vectors.entries()) {
      if (v.documentId === id && v.userId === userId) this.vectors.delete(k);
    }
    for (const [k, v] of this.jobs.entries()) {
      if (v.documentId === id && v.userId === userId) this.jobs.delete(k);
    }

    return {
      deleted: true,
      storagePath: existing.storagePath,
      fileName: existing.originalFileName,
    };
  }

  // ============================================================
  // PROCESSING JOBS
  // ============================================================
  async heartbeatProcessingJob(jobId: string): Promise<void> {
    if (!isValidId(jobId)) return;
    const job = this.jobs.get(jobId);
    if (job && job.status === 'RUNNING') {
      const now = new Date().toISOString();
      job.lockedAt = now;
      job.updatedAt = now;
    }
  }

  async claimProcessingJob(
    documentId: string,
    leaseTimeoutMs: number = config.JOB_LEASE_TIMEOUT_MS
  ): Promise<ProcessingJobRecord | null> {
    if (!isValidId(documentId)) return null;
    const safeLeaseMs = Math.max(1000, Math.floor(leaseTimeoutMs));
    const cutoff = Date.now() - safeLeaseMs;

    const docJobs = Array.from(this.jobs.values()).filter((j) => j.documentId === documentId);
    const hasActiveQueuedOrRunning = docJobs.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING');

    const eligible = docJobs
      .filter((j) => {
        if (j.status === 'QUEUED') return true;
        if (j.status === 'RUNNING') {
          const ts = Date.parse(j.lockedAt || j.updatedAt || j.startedAt || j.createdAt || '') || 0;
          return ts < cutoff;
        }
        if (j.status === 'FAILED' && !hasActiveQueuedOrRunning) return true;
        return false;
      })
      .sort((a, b) => {
        const rank = (s: string) => (s === 'QUEUED' ? 0 : s === 'RUNNING' ? 1 : 2);
        return rank(a.status) - rank(b.status) || (b.createdAt || '').localeCompare(a.createdAt || '');
      });

    const target = eligible[0];
    if (!target) return null;

    const wasRunning = target.status === 'RUNNING';
    const now = new Date().toISOString();
    target.status = 'RUNNING';
    target.attempts += 1;
    if (wasRunning) {
      target.lastError = 'Recovered abandoned processing job after heartbeat lease expiration.';
    }
    target.lockedAt = now;
    target.startedAt = target.startedAt || now;
    target.updatedAt = now;
    return { ...target };
  }

  async createOrResetRetryJob(
    doc: DocumentRecord,
    provider: 'qstash' | 'inline' | 'local',
    leaseTimeoutMs: number = config.JOB_LEASE_TIMEOUT_MS,
    forceRecoverStaleLocal: boolean = false
  ): Promise<ProcessingJobRecord> {
    const safeLeaseMs = Math.max(1000, Math.floor(leaseTimeoutMs));
    const cutoff = Date.now() - safeLeaseMs;
    const now = new Date().toISOString();

    const docJobs = Array.from(this.jobs.values())
      .filter((j) => j.documentId === doc.id)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const active = docJobs.find((j) => {
      if (j.status === 'QUEUED') return true;
      if (j.status === 'RUNNING') {
        const ts = Date.parse(j.lockedAt || j.updatedAt || j.startedAt || j.createdAt || '') || 0;
        return ts >= cutoff;
      }
      return false;
    });

    if (active) {
      const isOrphanedLocal =
        forceRecoverStaleLocal && (active.provider === 'local' || active.provider === 'inline');

      if (!isOrphanedLocal) {
        return { ...active };
      }

      if (active.status === 'QUEUED') {
        active.provider = provider;
        active.lockedAt = null;
        active.updatedAt = now;
        await this.updateDocument(doc.id, {
          status: 'UPLOADED',
          currentStage: 'Queued for retry',
          progress: 20,
          message: 'Document re-queued for background processing...',
          error: null,
        });
        return { ...active };
      }

      active.status = 'FAILED';
      active.lastError = 'Previous local processing worker terminated unexpectedly (recovered on retry).';
      active.updatedAt = now;
    }

    for (const j of docJobs) {
      if (j.status === 'RUNNING') {
        const ts = Date.parse(j.lockedAt || j.updatedAt || j.startedAt || j.createdAt || '') || 0;
        if (ts < cutoff) {
          j.status = 'FAILED';
          j.lastError = 'Previous processing worker heartbeat expired (abandoned job recovered).';
          j.updatedAt = now;
        }
      }
    }

    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const newJob: ProcessingJobRecord = {
      id: jobId,
      documentId: doc.id,
      userId: doc.userId,
      notebookId: doc.notebookId,
      status: 'QUEUED',
      provider,
      qstashMessageId: null,
      attempts: 0,
      maxAttempts: 3,
      lastError: null,
      lockedAt: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(jobId, newJob);

    await this.updateDocument(doc.id, {
      status: 'UPLOADED',
      currentStage: 'Queued for retry',
      progress: 20,
      message: 'Document re-queued for background processing...',
      error: null,
    });

    return { ...newJob };
  }

  async recoverStaleLocalJobsOnStartup(): Promise<Array<{ document: DocumentRecord; job: ProcessingJobRecord }>> {
    return [];
  }

  async updateJobProviderRef(jobId: string, provider: 'qstash' | 'inline' | 'local', qstashMessageId?: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) {
      job.provider = provider;
      if (qstashMessageId) job.qstashMessageId = qstashMessageId;
      job.updatedAt = new Date().toISOString();
    }
  }

  async requeueContinuationJob(jobId: string, qstashMessageId?: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) {
      job.status = 'QUEUED';
      job.lockedAt = null;
      job.attempts = 0;
      job.lastError = null;
      if (qstashMessageId) job.qstashMessageId = qstashMessageId;
      job.updatedAt = new Date().toISOString();
    }
  }

  async completeProcessingJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) {
      const now = new Date().toISOString();
      job.status = 'COMPLETED';
      job.completedAt = now;
      job.lastError = null;
      job.updatedAt = now;
    }
  }

  async failProcessingJob(jobId: string, errorMessage: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) {
      job.status = 'FAILED';
      job.lastError = errorMessage.slice(0, 1000);
      job.updatedAt = new Date().toISOString();
    }
  }

  async getLatestProcessingJob(documentId: string, userId: string): Promise<ProcessingJobRecord | null> {
    if (!isValidId(documentId) || !isValidId(userId)) return null;
    const list = Array.from(this.jobs.values())
      .filter((j) => j.documentId === documentId && j.userId === userId)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return list[0] ? { ...list[0] } : null;
  }

  // ============================================================
  // CHUNKS & VECTOR EMBEDDINGS
  // ============================================================
  async saveDocumentChunksAndVectors(
    documentId: string,
    userId: string,
    notebookId: string,
    chunks: DocumentChunk[],
    vectors: number[][]
  ): Promise<void> {
    if (!isValidId(documentId) || !isValidId(userId) || !isValidId(notebookId)) {
      throw new Error('Valid documentId, userId, and notebookId are required to store chunks.');
    }
    if (chunks.length !== vectors.length) {
      throw new Error('Chunk count and embedding vector count mismatch.');
    }

    const validatedVectors = vectors.map((vec, idx) =>
      validateEmbeddingVector(vec, `embedding vector at index ${idx}`)
    );

    for (const [k, v] of this.vectors.entries()) {
      if (v.documentId === documentId) this.vectors.delete(k);
    }
    for (const [k, v] of this.chunks.entries()) {
      if (v.documentId === documentId) this.chunks.delete(k);
    }

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      this.chunks.set(c.id, { ...c, documentId, userId, notebookId });
      this.vectors.set(c.id, {
        chunkId: c.id,
        documentId,
        userId,
        notebookId,
        embedding: validatedVectors[i],
      });
    }
  }

  async getDocumentChunks(documentId: string, userId?: string): Promise<DocumentChunk[]> {
    if (!isValidId(documentId)) return [];
    return Array.from(this.chunks.values())
      .filter((c) => c.documentId === documentId && (!userId || c.userId === userId))
      .sort((a, b) => a.chunkIndex - b.chunkIndex)
      .map((c) => ({ ...c }));
  }

  async getNotebookChunks(notebookId: string, userId: string, documentId?: string): Promise<DocumentChunk[]> {
    if (!isValidId(notebookId) || !isValidId(userId)) return [];
    const docFilter = documentId && isValidId(documentId) ? documentId : null;

    return Array.from(this.chunks.values())
      .filter((c) => {
        if (c.notebookId !== notebookId || c.userId !== userId) return false;
        if (docFilter && c.documentId !== docFilter) return false;
        const doc = this.documents.get(c.documentId);
        return doc?.status === 'COMPLETED';
      })
      .sort((a, b) => {
        if (!docFilter) {
          const da = this.documents.get(a.documentId)?.uploadDate || '';
          const db = this.documents.get(b.documentId)?.uploadDate || '';
          if (da !== db) return db.localeCompare(da);
        }
        return a.chunkIndex - b.chunkIndex;
      })
      .map((c) => ({ ...c }));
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
    if (!isValidId(userId) || !isValidId(notebookId)) return [];

    const normalize = (raw: string[], maxCount: number) =>
      Array.from(
        new Set(
          (raw || [])
            .map((t) => String(t || '').trim().toLowerCase())
            .filter((t) => t.length >= 2 && t.length <= 48 && /[a-z0-9]/.test(t))
        )
      ).slice(0, maxCount);

    const coreTerms = normalize(terms, 24);
    const coreSet = new Set(coreTerms);
    const synTerms = normalize(synonymTerms, 20).filter((t) => !coreSet.has(t));
    if (coreTerms.length === 0 && synTerms.length === 0) return [];

    const scoped = await this.getNotebookChunks(notebookId, userId, documentId);
    if (scoped.length === 0) return [];

    const totalDocs = Math.max(1, scoped.length);
    const allTerms = [
      ...coreTerms.map((t) => ({ term: t, isCore: true })),
      ...synTerms.map((t) => ({ term: t, isCore: false })),
    ];

    const prepared = scoped.map((c) => ({
      chunk: c,
      headLower: `${c.heading || ''} ${c.section || ''}`.toLowerCase(),
      textLower: (c.text || '').toLowerCase(),
    }));

    const termDf = new Map<string, number>();
    for (const { term } of allTerms) {
      let count = 0;
      for (const p of prepared) {
        if (p.headLower.includes(term) || p.textLower.includes(term)) count++;
      }
      termDf.set(term, Math.log((totalDocs + 1) / (count + 0.5)));
    }

    const scored: Array<{ chunk: DocumentChunk; score: number }> = [];
    for (const p of prepared) {
      let score = 0;
      let matchedCore = 0;
      for (const { term, isCore } of allTerms) {
        const inHead = p.headLower.includes(term);
        const inText = p.textLower.includes(term);
        if (!inHead && !inText) continue;
        if (isCore) matchedCore++;
        const idf = termDf.get(term) || 1;
        score += idf * (isCore ? 1.0 : 0.22) * (inHead ? 1.25 : 1.0);
      }
      if (score > 0) {
        score += matchedCore * 1.8;
        scored.push({ chunk: p.chunk, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.chunk.chunkIndex - b.chunk.chunkIndex);
    return scored.slice(0, Math.max(1, Math.min(200, Math.floor(limit)))).map((s) => s.chunk);
  }

  async searchVectorEmbeddings(params: {
    userId: string;
    notebookId: string;
    documentId?: string;
    queryVector: number[];
    limit: number;
  }): Promise<Array<{ chunk: DocumentChunk; cosineSimilarity: number }>> {
    const { userId, notebookId, documentId, queryVector, limit } = params;
    if (!isValidId(userId) || !isValidId(notebookId)) return [];
    const safeDocId = documentId && isValidId(documentId) ? documentId.trim() : null;

    const results: Array<{ chunk: DocumentChunk; cosineSimilarity: number }> = [];
    for (const vec of this.vectors.values()) {
      if (vec.userId !== userId || vec.notebookId !== notebookId) continue;
      if (safeDocId && vec.documentId !== safeDocId) continue;
      const doc = this.documents.get(vec.documentId);
      if (doc?.status !== 'COMPLETED') continue;
      const chunk = this.chunks.get(vec.chunkId);
      if (!chunk) continue;
      const sim = cosineSimilarity(queryVector, vec.embedding);
      results.push({ chunk: { ...chunk }, cosineSimilarity: sim });
    }

    results.sort((a, b) => b.cosineSimilarity - a.cosineSimilarity);
    return results.slice(0, Math.max(1, limit));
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
    if (!isValidId(userId) || !isValidId(notebookId)) return [];

    const safeStart = Math.max(1, Math.floor(pageStart));
    const safeEnd = Math.max(safeStart, Math.floor(pageEnd));
    const safeDocIds = new Set([
      ...(documentId && isValidId(documentId) ? [documentId.trim()] : []),
      ...((documentIds || []).filter(isValidId).map((id) => id.trim())),
    ]);
    const safeLimit = Math.max(1, Math.min(60, Math.floor(limit)));

    return Array.from(this.chunks.values())
      .filter((c) => {
        if (c.userId !== userId || c.notebookId !== notebookId) return false;
        const doc = this.documents.get(c.documentId);
        if (doc?.status !== 'COMPLETED') return false;
        if (safeDocIds.size > 0 && !safeDocIds.has(c.documentId)) return false;
        return c.pageStart <= safeEnd && c.pageEnd >= safeStart;
      })
      .sort((a, b) => {
        const da = this.documents.get(a.documentId)?.uploadDate || '';
        const db = this.documents.get(b.documentId)?.uploadDate || '';
        if (da !== db) return db.localeCompare(da);
        return a.chunkIndex - b.chunkIndex;
      })
      .slice(0, safeLimit)
      .map((c) => ({ ...c }));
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
    if (!isValidId(userId) || !isValidId(notebookId)) return [];
    const cleanQuery = (sectionQuery || '').trim().toLowerCase();
    if (cleanQuery.length < 2) return [];

    const safeDocIds = new Set([
      ...(documentId && isValidId(documentId) ? [documentId.trim()] : []),
      ...((documentIds || []).filter(isValidId).map((id) => id.trim())),
    ]);
    const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));

    const scoped = Array.from(this.chunks.values()).filter((c) => {
      if (c.userId !== userId || c.notebookId !== notebookId) return false;
      const doc = this.documents.get(c.documentId);
      if (doc?.status !== 'COMPLETED') return false;
      if (safeDocIds.size > 0 && !safeDocIds.has(c.documentId)) return false;
      return true;
    });

    const metaMatches = scoped.filter(
      (c) =>
        (c.heading || '').toLowerCase().includes(cleanQuery) ||
        (c.section || '').toLowerCase().includes(cleanQuery)
    );

    if (metaMatches.length > 0) {
      const anchorByDoc = new Map<string, { start: number; end: number }>();
      for (const m of metaMatches) {
        const prev = anchorByDoc.get(m.documentId);
        if (!prev) {
          anchorByDoc.set(m.documentId, { start: m.chunkIndex, end: m.chunkIndex });
        } else {
          prev.start = Math.min(prev.start, m.chunkIndex);
          prev.end = Math.max(prev.end, m.chunkIndex);
        }
      }

      return scoped
        .filter((c) => {
          const anchor = anchorByDoc.get(c.documentId);
          return anchor && c.chunkIndex >= anchor.start && c.chunkIndex <= Math.min(anchor.end, anchor.start + safeLimit - 1);
        })
        .sort((a, b) => a.chunkIndex - b.chunkIndex)
        .slice(0, safeLimit)
        .map((c) => ({ ...c }));
    }

    return scoped
      .filter((c) => (c.text || '').toLowerCase().includes(cleanQuery))
      .sort((a, b) => {
        const pa = a.pageStart > 15 ? 0 : 1;
        const pb = b.pageStart > 15 ? 0 : 1;
        return pa - pb || a.chunkIndex - b.chunkIndex;
      })
      .slice(0, safeLimit)
      .map((c) => ({ ...c }));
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
    if (!isValidId(userId) || !isValidId(notebookId)) return [];

    const safeDocIds = new Set([
      ...(documentId && isValidId(documentId) ? [documentId.trim()] : []),
      ...((documentIds || []).filter(isValidId).map((id) => id.trim())),
    ]);

    const groups = new Map<
      string,
      {
        documentId: string;
        fileName: string;
        totalPages: number;
        uploadDate: string;
        section: string;
        heading: string;
        firstPage: number;
        lastPage: number;
        chunkCount: number;
      }
    >();

    for (const c of this.chunks.values()) {
      if (c.userId !== userId || c.notebookId !== notebookId) continue;
      if (safeDocIds.size > 0 && !safeDocIds.has(c.documentId)) continue;
      const doc = this.documents.get(c.documentId);
      if (!doc || doc.status !== 'COMPLETED') continue;

      const sec = (c.section || '').trim() || 'Document Body';
      const head = (c.heading || '').trim() || (c.section || '').trim() || 'Overview';
      const key = `${doc.id}::${sec}::${head}`;
      const existing = groups.get(key);
      if (!existing) {
        groups.set(key, {
          documentId: doc.id,
          fileName: doc.originalFileName,
          totalPages: doc.totalPages || 1,
          uploadDate: doc.uploadDate || '',
          section: sec,
          heading: head,
          firstPage: c.pageStart,
          lastPage: c.pageEnd,
          chunkCount: 1,
        });
      } else {
        existing.firstPage = Math.min(existing.firstPage, c.pageStart);
        existing.lastPage = Math.max(existing.lastPage, c.pageEnd);
        existing.chunkCount += 1;
      }
    }

    return Array.from(groups.values())
      .sort((a, b) => b.uploadDate.localeCompare(a.uploadDate) || a.firstPage - b.firstPage)
      .slice(0, 100)
      .map(({ uploadDate: _u, ...rest }) => rest);
  }

  async getNotebookOverviewChunks(params: {
    userId: string;
    notebookId: string;
    documentId?: string;
    documentIds?: string[];
    maxTotalChunks?: number;
  }): Promise<DocumentChunk[]> {
    const { userId, notebookId, documentId, documentIds, maxTotalChunks = 10 } = params;
    if (!isValidId(userId) || !isValidId(notebookId)) return [];

    const safeDocIds = new Set([
      ...(documentId && isValidId(documentId) ? [documentId.trim()] : []),
      ...((documentIds || []).filter(isValidId).map((id) => id.trim())),
    ]);
    const safeMax = Math.max(2, Math.min(40, Math.floor(maxTotalChunks)));

    const byDoc = new Map<string, DocumentChunk[]>();
    for (const c of this.chunks.values()) {
      if (c.userId !== userId || c.notebookId !== notebookId) continue;
      if (safeDocIds.size > 0 && !safeDocIds.has(c.documentId)) continue;
      const doc = this.documents.get(c.documentId);
      if (doc?.status !== 'COMPLETED') continue;
      const list = byDoc.get(c.documentId) || [];
      list.push(c);
      byDoc.set(c.documentId, list);
    }

    const sampled: Array<{ chunk: DocumentChunk; docSampleRank: number; priorityTier: number; uploadDate: string }> = [];
    for (const [docId, docChunks] of byDoc.entries()) {
      docChunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
      const docTotal = docChunks.length;
      const step = Math.max(1, Math.floor(docTotal / 8));
      const uploadDate = this.documents.get(docId)?.uploadDate || '';
      let sampleRank = 0;

      docChunks.forEach((c, idx) => {
        const rn = idx + 1;
        if (rn <= 2 || docTotal <= 8 || (rn - 1) % step === 0 || rn === docTotal) {
          sampleRank += 1;
          sampled.push({
            chunk: c,
            docSampleRank: sampleRank,
            priorityTier: rn <= 2 ? 0 : 1,
            uploadDate,
          });
        }
      });
    }

    sampled.sort(
      (a, b) =>
        a.docSampleRank - b.docSampleRank ||
        a.priorityTier - b.priorityTier ||
        b.uploadDate.localeCompare(a.uploadDate) ||
        a.chunk.chunkIndex - b.chunk.chunkIndex
    );

    return sampled.slice(0, safeMax).map((s) => ({ ...s.chunk }));
  }

  async deleteVectorsByDocumentId(documentId: string, userId?: string): Promise<number> {
    if (!isValidId(documentId)) return 0;
    let count = 0;
    for (const [k, v] of this.vectors.entries()) {
      if (v.documentId === documentId && (!userId || v.userId === userId)) {
        this.vectors.delete(k);
        count++;
      }
    }
    return count;
  }

  async getVectorCountForUser(userId: string): Promise<number> {
    if (!isValidId(userId)) return 0;
    let count = 0;
    for (const v of this.vectors.values()) {
      if (v.userId === userId) count++;
    }
    return count;
  }

  // ============================================================
  // CHAT MESSAGES
  // ============================================================
  async getChatMessages(notebookId: string, userId: string): Promise<ChatMessageRecord[]> {
    if (!isValidId(notebookId) || !isValidId(userId)) return [];
    return Array.from(this.chatMessages.values())
      .filter((m) => m.notebookId === notebookId && m.userId === userId)
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id))
      .map((m) => ({ ...m }));
  }

  async saveChatMessage(msg: ChatMessageRecord): Promise<ChatMessageRecord> {
    if (!isValidId(msg.id) || !isValidId(msg.userId) || !isValidId(msg.notebookId)) {
      throw new Error('Valid chat message ID, userId, and notebookId are required.');
    }

    const existing = this.chatMessages.get(msg.id);
    if (existing && (existing.userId !== msg.userId || existing.notebookId !== msg.notebookId)) {
      throw new Error('Chat message ownership mismatch.');
    }

    const parsedCreatedAt =
      typeof msg.createdAt === 'string' && !Number.isNaN(Date.parse(msg.createdAt))
        ? new Date(Date.parse(msg.createdAt)).toISOString()
        : existing?.createdAt || new Date().toISOString();

    const saved: ChatMessageRecord = {
      id: msg.id,
      userId: msg.userId,
      notebookId: msg.notebookId,
      sender: msg.sender,
      text: msg.text,
      timestamp: msg.timestamp || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      sourceReferences: msg.sourceReferences || [],
      isGrounded: Boolean(msg.isGrounded),
      retrievalScore: Number(msg.retrievalScore || 0),
      insufficientInfo: Boolean(msg.insufficientInfo),
      createdAt: parsedCreatedAt,
    };

    this.chatMessages.set(saved.id, saved);
    return { ...saved };
  }

  async clearChatMessages(notebookId: string, userId: string): Promise<void> {
    if (!isValidId(notebookId) || !isValidId(userId)) return;
    for (const [k, v] of this.chatMessages.entries()) {
      if (v.notebookId === notebookId && v.userId === userId) {
        this.chatMessages.delete(k);
      }
    }
  }

  // ============================================================
  // SUMMARIES
  // ============================================================
  async saveDocumentSummary(summary: DocumentSummaryRecord): Promise<DocumentSummaryRecord> {
    if (!isValidId(summary.documentId) || !isValidId(summary.notebookId) || !isValidId(summary.userId)) {
      throw new Error('Valid documentId, notebookId, and userId are required.');
    }
    const saved: DocumentSummaryRecord = {
      documentId: summary.documentId,
      userId: summary.userId,
      notebookId: summary.notebookId,
      originalFileName: summary.originalFileName,
      summary: summary.summary,
      pageCount: summary.pageCount || 1,
      fileSize: summary.fileSize,
      generatedAt: summary.generatedAt,
      sourceChunkCount: summary.sourceChunkCount || 0,
    };
    this.documentSummaries.set(saved.documentId, saved);
    return { ...saved };
  }

  async getDocumentSummary(documentId: string, userId?: string): Promise<DocumentSummaryRecord | undefined> {
    if (!isValidId(documentId)) return undefined;
    const sum = this.documentSummaries.get(documentId);
    if (!sum) return undefined;
    if (userId && sum.userId !== userId) return undefined;
    return { ...sum };
  }

  async getAllDocumentSummaries(notebookId: string, userId: string): Promise<DocumentSummaryRecord[]> {
    if (!isValidId(notebookId) || !isValidId(userId)) return [];
    return Array.from(this.documentSummaries.values())
      .filter((s) => s.notebookId === notebookId && s.userId === userId)
      .map((s) => ({ ...s }));
  }

  async saveChatSummary(summary: ChatSummaryRecord): Promise<ChatSummaryRecord> {
    if (!isValidId(summary.notebookId) || !isValidId(summary.userId)) {
      throw new Error('Valid notebookId and userId are required.');
    }
    const saved: ChatSummaryRecord = {
      notebookId: summary.notebookId,
      userId: summary.userId,
      summary: summary.summary,
      generatedAt: summary.generatedAt,
      messageCount: summary.messageCount || 0,
      lastMessageId: summary.lastMessageId,
    };
    this.chatSummaries.set(`${saved.userId}::${saved.notebookId}`, saved);
    return { ...saved };
  }

  async getChatSummary(notebookId: string, userId: string): Promise<ChatSummaryRecord | undefined> {
    if (!isValidId(notebookId) || !isValidId(userId)) return undefined;
    const sum = this.chatSummaries.get(`${userId}::${notebookId}`);
    return sum ? { ...sum } : undefined;
  }

  async clearChatSummary(notebookId: string, userId: string): Promise<boolean> {
    if (!isValidId(notebookId) || !isValidId(userId)) return false;
    return this.chatSummaries.delete(`${userId}::${notebookId}`);
  }

  // ============================================================
  // EXAM RESULTS & RECENT ACTIVITY
  // ============================================================
  async saveExamResult(exam: ExamResultRecord): Promise<ExamResultRecord> {
    if (this.examResults.has(exam.examId)) {
      const err: any = new Error('Duplicate exam ID');
      err.code = '23505';
      throw err;
    }
    const saved: ExamResultRecord = {
      ...exam,
      createdAt: exam.createdAt || new Date().toISOString(),
    };
    this.examResults.set(saved.examId, saved);

    const nb = this.notebooks.get(exam.notebookId);
    if (nb && nb.userId === exam.userId) {
      nb.progress = Math.min(100, Math.max(nb.progress, exam.percentage));
      nb.lastStudied = 'Just now';
      nb.updatedAt = new Date().toISOString();
    }
    return { ...saved };
  }

  async getExamResults(userId: string): Promise<ExamResultRecord[]> {
    if (!isValidId(userId)) return [];
    return Array.from(this.examResults.values())
      .filter((e) => e.userId === userId)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map((e) => ({ ...e }));
  }

  async addActivity(item: RecentActivityRecord): Promise<RecentActivityRecord> {
    const id = item.id || `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const record: RecentActivityRecord = {
      id,
      userId: item.userId,
      type: item.type,
      title: item.title,
      subtitle: item.subtitle,
      timestamp: item.timestamp || 'Just now',
      score: item.score,
      notebookTitle: item.notebookTitle || 'Workspace',
      createdAt: item.createdAt || now,
    };
    this.activities.set(id, record);
    return { ...record };
  }

  async getRecentActivity(userId: string, limit: number = 25): Promise<RecentActivityRecord[]> {
    if (!isValidId(userId)) return [];
    const safeLimit = Math.max(1, Math.min(limit, 100));
    return Array.from(this.activities.values())
      .filter((a) => a.userId === userId)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .slice(0, safeLimit)
      .map((a) => ({
        ...a,
        timestamp: formatRelTime(a.createdAt, a.timestamp || 'Just now'),
      }));
  }

  async clearRecentActivity(userId: string): Promise<void> {
    if (!isValidId(userId)) return;
    for (const [k, v] of this.activities.entries()) {
      if (v.userId === userId) this.activities.delete(k);
    }
  }

  // ============================================================
  // LEARNING ANALYTICS
  // ============================================================
  async getAnalyticsOverview(
    userId: string,
    options?: { notebookId?: string; days?: 7 | 14 | 30 }
  ): Promise<AnalyticsSummaryResponse | null> {
    if (!isValidId(userId)) return null;
    const cleanUserId = userId.trim();
    const cleanNotebookId = options?.notebookId && isValidId(options.notebookId) ? options.notebookId.trim() : null;
    const days: 7 | 14 | 30 = options?.days === 7 || options?.days === 14 ? options.days : 30;

    let filterNotebookTitle: string | null = null;
    if (cleanNotebookId) {
      const targetNb = await this.getNotebook(cleanNotebookId, cleanUserId);
      if (!targetNb) return null;
      filterNotebookTitle = targetNb.title;
    }

    const userNotebooks = Array.from(this.notebooks.values())
      .filter((n) => n.userId === cleanUserId && (!cleanNotebookId || n.id === cleanNotebookId))
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const userDocs = Array.from(this.documents.values()).filter(
      (d) => d.userId === cleanUserId && (!cleanNotebookId || d.notebookId === cleanNotebookId)
    );
    const userQsets = Array.from(this.questionSets.values())
      .filter((q) => q.userId === cleanUserId && (!cleanNotebookId || q.notebookId === cleanNotebookId))
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const userChats = Array.from(this.chatMessages.values()).filter(
      (m) => m.userId === cleanUserId && (!cleanNotebookId || m.notebookId === cleanNotebookId)
    );
    const userExams = Array.from(this.examResults.values())
      .filter((e) => e.userId === cleanUserId && (!cleanNotebookId || e.notebookId === cleanNotebookId))
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.examId.localeCompare(b.examId));

    const docStatsByNotebook = new Map<
      string,
      { totalDocuments: number; completedDocuments: number; failedDocuments: number; processingDocuments: number; latestUploadAt: string | null }
    >();
    let totalDocuments = 0;
    let completedDocuments = 0;
    let failedDocuments = 0;
    let processingDocuments = 0;

    for (const d of userDocs) {
      totalDocuments++;
      if (d.status === 'COMPLETED') completedDocuments++;
      else if (d.status === 'FAILED') failedDocuments++;
      else processingDocuments++;

      const prev = docStatsByNotebook.get(d.notebookId) || {
        totalDocuments: 0,
        completedDocuments: 0,
        failedDocuments: 0,
        processingDocuments: 0,
        latestUploadAt: null,
      };
      prev.totalDocuments++;
      if (d.status === 'COMPLETED') prev.completedDocuments++;
      else if (d.status === 'FAILED') prev.failedDocuments++;
      else prev.processingDocuments++;
      const uploadIso = d.uploadDate ? new Date(d.uploadDate).toISOString() : null;
      if (uploadIso && (!prev.latestUploadAt || uploadIso > prev.latestUploadAt)) {
        prev.latestUploadAt = uploadIso;
      }
      docStatsByNotebook.set(d.notebookId, prev);
    }

    const byType: Record<string, number> = {};
    const byDifficulty: Record<string, number> = {};
    let totalQuestionsInSavedSets = 0;
    const qsetsByNotebook = new Map<
      string,
      { savedQuestionSetCount: number; savedQuestionCount: number; latestCreatedAt: string | null }
    >();

    for (const qs of userQsets) {
      const qArr = Array.isArray(qs.questions) ? qs.questions : [];
      const rowCount = qArr.length > 0 ? qArr.length : Math.max(0, Number(qs.questionCount || 0));
      totalQuestionsInSavedSets += rowCount;

      if (qArr.length > 0) {
        for (const q of qArr) {
          const qType = q?.type?.trim() || qs.questionType || 'mcq';
          const qDiff = q?.difficulty?.trim() || qs.difficulty || 'medium';
          byType[qType] = (byType[qType] || 0) + 1;
          byDifficulty[qDiff] = (byDifficulty[qDiff] || 0) + 1;
        }
      } else if (rowCount > 0) {
        byType[qs.questionType || 'mcq'] = (byType[qs.questionType || 'mcq'] || 0) + rowCount;
        byDifficulty[qs.difficulty || 'medium'] = (byDifficulty[qs.difficulty || 'medium'] || 0) + rowCount;
      }

      const prev = qsetsByNotebook.get(qs.notebookId) || {
        savedQuestionSetCount: 0,
        savedQuestionCount: 0,
        latestCreatedAt: null,
      };
      prev.savedQuestionSetCount++;
      prev.savedQuestionCount += rowCount;
      if (qs.createdAt && (!prev.latestCreatedAt || qs.createdAt > prev.latestCreatedAt)) {
        prev.latestCreatedAt = qs.createdAt;
      }
      qsetsByNotebook.set(qs.notebookId, prev);
    }

    const questionBank: QuestionBankStats = {
      savedSetCount: userQsets.length,
      totalSavedQuestions: totalQuestionsInSavedSets,
      byType,
      byDifficulty,
    };

    const chatByNotebook = new Map<string, { chatMessageCount: number; latestChatAt: string | null }>();
    for (const m of userChats) {
      const prev = chatByNotebook.get(m.notebookId) || { chatMessageCount: 0, latestChatAt: null };
      prev.chatMessageCount++;
      if (m.createdAt && (!prev.latestChatAt || m.createdAt > prev.latestChatAt)) {
        prev.latestChatAt = m.createdAt;
      }
      chatByNotebook.set(m.notebookId, prev);
    }

    const scoreProgression: ScoreTrendPoint[] = [];
    const examsByNotebook = new Map<
      string,
      { examCount: number; sumPercentage: number; highestScore: number | null; latestExamAt: string | null }
    >();
    const topicAcc = new Map<
      string,
      { topic: string; correctCount: number; totalQuestions: number; examIds: Set<string>; notebookIds: Set<string>; notebookTitles: Set<string> }
    >();

    let totalCorrectAnswers = 0;
    let totalIncorrectAnswers = 0;
    let totalSkippedQuestions = 0;
    let totalExamTimeSeconds = 0;
    let scoreSum = 0;
    let highestExamScore: number | null = null;
    let lowestExamScore: number | null = null;

    for (const ex of userExams) {
      const correct = Math.max(0, Number(ex.correctCount || 0));
      const incorrect = Math.max(0, Number(ex.incorrectCount || 0));
      const skipped = Math.max(0, Number(ex.skippedCount || 0));
      const totalQ = Math.max(0, Number(ex.totalQuestions || 0));
      const pct = Math.max(0, Math.min(100, Number(ex.percentage || 0)));
      const timeSec = Math.max(0, Number(ex.timeTakenSeconds || 0));
      const createdAtIso = ex.createdAt ? new Date(ex.createdAt).toISOString() : new Date().toISOString();

      totalCorrectAnswers += correct;
      totalIncorrectAnswers += incorrect;
      totalSkippedQuestions += skipped;
      totalExamTimeSeconds += timeSec;
      scoreSum += pct;
      highestExamScore = highestExamScore === null ? pct : Math.max(highestExamScore, pct);
      lowestExamScore = lowestExamScore === null ? pct : Math.min(lowestExamScore, pct);

      scoreProgression.push({
        examId: ex.examId,
        date: createdAtIso.slice(0, 10),
        createdAt: createdAtIso,
        notebookId: ex.notebookId,
        notebookTitle: ex.notebookTitle,
        score: pct,
        correctCount: correct,
        incorrectCount: incorrect,
        skippedCount: skipped,
        totalQuestions: totalQ,
        timeTakenSeconds: timeSec,
      });

      const nbEx = examsByNotebook.get(ex.notebookId) || {
        examCount: 0,
        sumPercentage: 0,
        highestScore: null,
        latestExamAt: null,
      };
      nbEx.examCount++;
      nbEx.sumPercentage += pct;
      nbEx.highestScore = nbEx.highestScore === null ? pct : Math.max(nbEx.highestScore, pct);
      if (!nbEx.latestExamAt || createdAtIso > nbEx.latestExamAt) nbEx.latestExamAt = createdAtIso;
      examsByNotebook.set(ex.notebookId, nbEx);

      if (Array.isArray(ex.topicPerformance)) {
        for (const tp of ex.topicPerformance) {
          if (!tp || typeof tp !== 'object') continue;
          const rawTopic = typeof tp.topic === 'string' ? tp.topic.trim() : '';
          if (!rawTopic) continue;
          const tpTotal = Number(tp.total);
          const tpScore = Number(tp.score);
          if (!Number.isFinite(tpTotal) || tpTotal <= 0 || !Number.isFinite(tpScore) || tpScore < 0) continue;
          const key = rawTopic.toLowerCase();
          const prev = topicAcc.get(key) || {
            topic: rawTopic,
            correctCount: 0,
            totalQuestions: 0,
            examIds: new Set(),
            notebookIds: new Set(),
            notebookTitles: new Set(),
          };
          prev.correctCount += Math.min(tpScore, tpTotal);
          prev.totalQuestions += tpTotal;
          prev.examIds.add(ex.examId);
          if (ex.notebookId) prev.notebookIds.add(ex.notebookId);
          if (ex.notebookTitle) prev.notebookTitles.add(ex.notebookTitle);
          topicAcc.set(key, prev);
        }
      }
    }

    const allTopics: TopicMasteryItem[] = Array.from(topicAcc.values())
      .map((entry) => {
        const accuracy = Math.round((entry.correctCount / entry.totalQuestions) * 100);
        const status: 'strong' | 'moderate' | 'weak' = accuracy >= 75 ? 'strong' : accuracy >= 70 ? 'moderate' : 'weak';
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

    // Activity trend over last N UTC days
    const endDate = new Date();
    const dayKeys: string[] = [];
    const dayMap = new Map<string, ActivityTrendPoint>();
    for (let i = days - 1; i >= 0; i--) {
      const dt = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() - i));
      const key = dt.toISOString().slice(0, 10);
      dayKeys.push(key);
      dayMap.set(key, {
        date: key,
        totalCount: 0,
        examsCount: 0,
        documentsCount: 0,
        questionSetsCount: 0,
        chatMessagesCount: 0,
      });
    }

    let anyEventsInWindow = false;
    const recordEvent = (iso: string | undefined, field: keyof Omit<ActivityTrendPoint, 'date' | 'totalCount'>) => {
      if (!iso) return;
      const dayKey = new Date(iso).toISOString().slice(0, 10);
      const bucket = dayMap.get(dayKey);
      if (bucket) {
        bucket[field] += 1;
        bucket.totalCount += 1;
        anyEventsInWindow = true;
      }
    };
    for (const ex of userExams) recordEvent(ex.createdAt, 'examsCount');
    for (const d of userDocs) recordEvent(d.uploadDate, 'documentsCount');
    for (const qs of userQsets) recordEvent(qs.createdAt, 'questionSetsCount');
    for (const m of userChats) recordEvent(m.createdAt, 'chatMessagesCount');

    const activityTrend = anyEventsInWindow ? dayKeys.map((k) => dayMap.get(k)!) : [];

    const notebooks: NotebookAnalyticsItem[] = userNotebooks.map((nb) => {
      const ds = docStatsByNotebook.get(nb.id) || {
        totalDocuments: 0,
        completedDocuments: 0,
        failedDocuments: 0,
        processingDocuments: 0,
        latestUploadAt: null,
      };
      const qs = qsetsByNotebook.get(nb.id) || { savedQuestionSetCount: 0, savedQuestionCount: 0, latestCreatedAt: null };
      const cs = chatByNotebook.get(nb.id) || { chatMessageCount: 0, latestChatAt: null };
      const es = examsByNotebook.get(nb.id) || { examCount: 0, sumPercentage: 0, highestScore: null, latestExamAt: null };

      const timestamps = [nb.updatedAt || null, nb.createdAt || null, ds.latestUploadAt, qs.latestCreatedAt, cs.latestChatAt, es.latestExamAt].filter(
        (t): t is string => Boolean(t)
      );

      return {
        notebookId: nb.id,
        title: nb.title,
        code: nb.code || '',
        totalDocuments: ds.totalDocuments,
        completedDocuments: ds.completedDocuments,
        failedDocuments: ds.failedDocuments,
        processingDocuments: ds.processingDocuments,
        savedQuestionSetCount: qs.savedQuestionSetCount,
        savedQuestionCount: qs.savedQuestionCount,
        chatMessageCount: cs.chatMessageCount,
        examCount: es.examCount,
        averageScore: es.examCount > 0 ? Math.round(es.sumPercentage / es.examCount) : null,
        highestScore: es.highestScore,
        latestActivityAt: timestamps.length > 0 ? timestamps.sort().at(-1) || null : null,
      };
    });

    const totalExamsAttempted = userExams.length;
    const overview: AnalyticsOverviewStats = {
      totalNotebooks: userNotebooks.length,
      totalDocuments,
      completedDocuments,
      failedDocuments,
      processingDocuments,
      totalSavedQuestionSets: userQsets.length,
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
  // QUESTION SETS
  // ============================================================
  async createQuestionSet(
    input: Omit<QuestionSetRecord, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<QuestionSetRecord> {
    if (!isValidId(input.userId) || !isValidId(input.notebookId)) {
      throw new Error('Valid userId and notebookId are required to save question sets.');
    }

    const userId = input.userId.trim();
    const notebookId = input.notebookId.trim();
    const nb = this.notebooks.get(notebookId);
    if (!nb || nb.userId !== userId) {
      throw new Error('Notebook not found or not owned by user.');
    }

    const id = input.id && isValidId(input.id) ? input.id.trim() : `qset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const sourceDocIds = Array.from(new Set((input.sourceDocumentIds || []).filter(isValidId).map((d) => d.trim())));
    let verifiedDocNames: string[] = Array.isArray(input.sourceDocumentNames)
      ? input.sourceDocumentNames.map((n) => String(n || '').trim()).filter(Boolean)
      : [];

    if (sourceDocIds.length > 0) {
      const foundDocs: DocumentRecord[] = [];
      for (const did of sourceDocIds) {
        const doc = this.documents.get(did);
        if (!doc || doc.userId !== userId || doc.notebookId !== notebookId) {
          throw new Error('One or more source documents do not belong to the user or notebook.');
        }
        foundDocs.push(doc);
      }
      if (verifiedDocNames.length === 0) {
        verifiedDocNames = foundDocs.map((d) => d.originalFileName);
      }
    }

    const now = new Date().toISOString();
    const questionsArray = Array.isArray(input.questions) ? input.questions : [];
    const saved: QuestionSetRecord = {
      id,
      userId,
      notebookId,
      title: input.title.trim(),
      sourceDocumentIds: sourceDocIds,
      sourceDocumentNames: verifiedDocNames,
      topic: (input.topic || 'All Topics').trim(),
      questionType: input.questionType,
      difficulty: input.difficulty,
      includeAnswers: Boolean(input.includeAnswers),
      questionCount: questionsArray.length,
      questions: questionsArray,
      createdAt: now,
      updatedAt: now,
    };

    this.questionSets.set(id, saved);
    return { ...saved };
  }

  async getQuestionSetsByNotebook(notebookId: string, userId: string): Promise<QuestionSetRecord[]> {
    if (!isValidId(notebookId) || !isValidId(userId)) return [];
    const nb = this.notebooks.get(notebookId.trim());
    if (!nb || nb.userId !== userId.trim()) return [];
    return Array.from(this.questionSets.values())
      .filter((qs) => qs.notebookId === notebookId.trim() && qs.userId === userId.trim())
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map((qs) => ({ ...qs }));
  }

  async getQuestionSetById(setId: string, userId: string): Promise<QuestionSetRecord | null> {
    if (!isValidId(setId) || !isValidId(userId)) return null;
    const qs = this.questionSets.get(setId.trim());
    if (!qs || qs.userId !== userId.trim()) return null;
    return { ...qs };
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
    if (!isValidId(setId) || !isValidId(userId)) return null;
    const existing = this.questionSets.get(setId.trim());
    if (!existing || existing.userId !== userId.trim()) return null;

    if (typeof updates.title === 'string' && updates.title.trim()) existing.title = updates.title.trim();
    if (typeof updates.topic === 'string' && updates.topic.trim()) existing.topic = updates.topic.trim();
    if (typeof updates.includeAnswers === 'boolean') existing.includeAnswers = updates.includeAnswers;
    if (Array.isArray(updates.questions)) {
      existing.questions = updates.questions;
      existing.questionCount = updates.questions.length;
    }
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  async deleteQuestionSet(setId: string, userId: string): Promise<boolean> {
    if (!isValidId(setId) || !isValidId(userId)) return false;
    const existing = this.questionSets.get(setId.trim());
    if (!existing || existing.userId !== userId.trim()) return false;
    return this.questionSets.delete(setId.trim());
  }

  async clearAllUserData(userId: string): Promise<string[]> {
    if (!isValidId(userId)) return [];
    const storagePaths: string[] = [];
    for (const doc of this.documents.values()) {
      if (doc.userId === userId && doc.storagePath) storagePaths.push(doc.storagePath);
    }

    for (const [k, v] of this.activities.entries()) if (v.userId === userId) this.activities.delete(k);
    for (const [k, v] of this.questionSets.entries()) if (v.userId === userId) this.questionSets.delete(k);
    for (const [k, v] of this.examResults.entries()) if (v.userId === userId) this.examResults.delete(k);
    for (const [k, v] of this.chatMessages.entries()) if (v.userId === userId) this.chatMessages.delete(k);
    for (const [k, v] of this.chatSummaries.entries()) if (v.userId === userId) this.chatSummaries.delete(k);
    for (const [k, v] of this.documentSummaries.entries()) if (v.userId === userId) this.documentSummaries.delete(k);
    for (const [k, v] of this.vectors.entries()) if (v.userId === userId) this.vectors.delete(k);
    for (const [k, v] of this.chunks.entries()) if (v.userId === userId) this.chunks.delete(k);
    for (const [k, v] of this.jobs.entries()) if (v.userId === userId) this.jobs.delete(k);
    for (const [k, v] of this.documents.entries()) if (v.userId === userId) this.documents.delete(k);
    for (const [k, v] of this.notebooks.entries()) if (v.userId === userId) this.notebooks.delete(k);

    return storagePaths;
  }
}

export const inMemoryDb = new InMemoryDatabase();
