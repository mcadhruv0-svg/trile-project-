import {
  Notebook,
  DocumentItem,
  ChatMessage,
  NotebookChatSummary,
  DocumentSummary,
  PracticeQuestion,
  QuestionDifficultyFilter,
  QuestionSetRecord,
  QuestionType,
  ExamResult,
  AnalyticsSummaryResponse,
  AnalyticsTimeframeDays,
  RecentActivityItem,
  StudentProfile,
  SourceReference,
  DocumentChunk,
} from '../types';
import { getMissingClientEnvVars, getSupabaseClient, isSupabaseClientConfigured } from '../lib/supabase';

export class ApiError extends Error {
  code?: string;
  retryable: boolean;
  statusCode?: number;

  constructor(message: string, code?: string, retryable: boolean = false, statusCode?: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.retryable = retryable;
    this.statusCode = statusCode;
  }
}

export function normalizeExamQuestion(q: PracticeQuestion): PracticeQuestion {
  if (q && q.type === 'true_false') {
    const hasValidOpts =
      Array.isArray(q.options) &&
      q.options.length >= 2 &&
      q.options.every((o) => typeof o === 'string' && o.trim().length > 0);
    return {
      ...q,
      options: hasValidOpts ? q.options : ['True', 'False'],
    };
  }
  return q;
}

export function resolveCorrectOptionIndex(q: PracticeQuestion | null | undefined): number | null {
  if (!q || q.correctAnswer === undefined || q.correctAnswer === null) {
    return null;
  }

  const isTrueFalse =
    q.type === 'true_false' ||
    (!q.type &&
      Array.isArray(q.options) &&
      q.options.length === 2 &&
      (typeof q.correctAnswer === 'boolean' ||
        /^(true|false)$/i.test(String(q.correctAnswer).trim())));

  if (isTrueFalse) {
    const opts =
      Array.isArray(q.options) && q.options.length >= 2 ? q.options : ['True', 'False'];
    if (typeof q.correctAnswer === 'boolean') {
      const target = q.correctAnswer ? 'true' : 'false';
      const found = opts.findIndex((o) => o.trim().toLowerCase() === target);
      return found >= 0 ? found : q.correctAnswer ? 0 : 1;
    }
    if (typeof q.correctAnswer === 'number') {
      return Number.isInteger(q.correctAnswer) &&
        (q.correctAnswer === 0 || q.correctAnswer === 1) &&
        q.correctAnswer < opts.length
        ? q.correctAnswer
        : null;
    }
    const norm = String(q.correctAnswer).trim().toLowerCase();
    if (norm === 'true') {
      const found = opts.findIndex((o) => o.trim().toLowerCase() === 'true');
      return found >= 0 ? found : 0;
    }
    if (norm === 'false') {
      const found = opts.findIndex((o) => o.trim().toLowerCase() === 'false');
      return found >= 0 ? found : 1;
    }
    if (norm === '0' || norm === '1') {
      const idx = Number(norm);
      return idx < opts.length ? idx : null;
    }
    return null;
  }

  if (q.type && q.type !== 'mcq') {
    return null;
  }

  if (typeof q.correctAnswer === 'boolean') {
    return null;
  }

  const maxLen = Array.isArray(q.options) ? q.options.length : 4;
  if (typeof q.correctAnswer === 'number') {
    return Number.isInteger(q.correctAnswer) && q.correctAnswer >= 0 && q.correctAnswer < maxLen
      ? q.correctAnswer
      : null;
  }

  const trimmed = String(q.correctAnswer).trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const idx = Number(trimmed);
  return Number.isInteger(idx) && idx >= 0 && idx < maxLen ? idx : null;
}

export function isQuestionExamEligible(q: PracticeQuestion | null | undefined): boolean {
  if (!q || typeof q.question !== 'string' || !q.question.trim()) {
    return false;
  }
  if (q.type && q.type !== 'mcq' && q.type !== 'true_false') {
    return false;
  }
  if (q.type === 'true_false') {
    if (
      q.options !== undefined &&
      (!Array.isArray(q.options) ||
        (q.options.length > 0 &&
          (q.options.length < 2 ||
            q.options.some((o) => typeof o !== 'string' || !o.trim()))))
    ) {
      return false;
    }
    return resolveCorrectOptionIndex(normalizeExamQuestion(q)) !== null;
  }

  if (!Array.isArray(q.options)) return false;
  if (q.type === 'mcq' && q.options.length !== 4) return false;
  if (!q.type && q.options.length < 2) return false;
  if (q.options.some((o) => typeof o !== 'string' || !o.trim())) return false;
  return resolveCorrectOptionIndex(q) !== null;
}

export function isQuestionSetExamEligible(questions: PracticeQuestion[]): {
  eligible: boolean;
  reason?: string;
} {
  if (!Array.isArray(questions) || questions.length === 0) {
    return {
      eligible: false,
      reason: 'Generate or open an MCQ or True/False set to take a timed exam.',
    };
  }

  const hasNonExamType = questions.some(
    (q) => Boolean(q?.type) && q.type !== 'mcq' && q.type !== 'true_false'
  );
  if (hasNonExamType) {
    return {
      eligible: false,
      reason:
        'Only MCQ and True/False sets can be taken as timed exams. Short, Long, Fill-in-Blank, Conceptual, Scenario, and Viva questions stay in Practice Mode.',
    };
  }

  const missingAnswers = questions.some(
    (q) =>
      q?.correctAnswer === undefined ||
      q?.correctAnswer === null ||
      String(q.correctAnswer).trim() === ''
  );
  if (missingAnswers) {
    return {
      eligible: false,
      reason:
        'Sets generated without answers cannot be graded in a timed exam. Regenerate with Include Answers enabled.',
    };
  }

  const allValid = questions.every((q) => isQuestionExamEligible(q));
  if (!allValid) {
    return {
      eligible: false,
      reason:
        'One or more questions in this set have incomplete options or invalid answer keys for a timed exam.',
    };
  }

  return { eligible: true };
}

const STORAGE_KEYS = {
  REMEMBER_EMAIL: 'studyai_remembered_email',
  LOCAL_SESSION_TOKEN: 'studyai_local_session_token',
};

export interface AuthCallbackResult {
  status: 'none' | 'error' | 'confirmed';
  code?: 'OTP_EXPIRED' | 'ACCESS_DENIED' | 'CONFIRMATION_ERROR';
  message?: string;
  cleanedSearch?: string;
  cleanedHash?: string;
  shouldCleanUrl?: boolean;
}

export function getSafeBrowserOrigin(): string | undefined {
  if (typeof window === 'undefined' || !window.location?.origin) {
    return undefined;
  }
  const origin = window.location.origin.trim();
  return /^https?:\/\//i.test(origin) ? origin : undefined;
}

const SUPABASE_CALLBACK_ERROR_KEYS = ['error', 'error_code', 'error_description'];

export function parseSupabaseCallbackParams(search: string, hash: string): AuthCallbackResult {
  const rawSearch = search.startsWith('?') ? search.slice(1) : search;
  const rawHash = hash.startsWith('#') ? hash.slice(1) : hash;

  const searchParams = new URLSearchParams(rawSearch);
  const hashParams = new URLSearchParams(rawHash);

  const error = hashParams.get('error') || searchParams.get('error') || '';
  const errorCode = hashParams.get('error_code') || searchParams.get('error_code') || '';
  const errorDescRaw =
    hashParams.get('error_description') || searchParams.get('error_description') || '';
  const errorDesc = errorDescRaw.replace(/\+/g, ' ').trim();

  if (error || errorCode || errorDesc) {
    for (const k of SUPABASE_CALLBACK_ERROR_KEYS) {
      searchParams.delete(k);
      hashParams.delete(k);
    }

    const nextSearch = searchParams.toString();
    const nextHash = hashParams.toString();

    const lowerCode = errorCode.toLowerCase();
    const lowerDesc = errorDesc.toLowerCase();

    if (lowerCode === 'otp_expired' || lowerDesc.includes('expired')) {
      return {
        status: 'error',
        code: 'OTP_EXPIRED',
        message:
          'Your email confirmation link has expired or has already been used. Enter your email below and click "Resend confirmation email" for a fresh link.',
        cleanedSearch: nextSearch ? `?${nextSearch}` : '',
        cleanedHash: nextHash ? `#${nextHash}` : '',
        shouldCleanUrl: true,
      };
    }

    if (error.toLowerCase() === 'access_denied' || lowerCode === 'access_denied') {
      return {
        status: 'error',
        code: 'ACCESS_DENIED',
        message:
          errorDesc ||
          'Email confirmation could not be verified (access denied). Please request a new confirmation email below.',
        cleanedSearch: nextSearch ? `?${nextSearch}` : '',
        cleanedHash: nextHash ? `#${nextHash}` : '',
        shouldCleanUrl: true,
      };
    }

    return {
      status: 'error',
      code: 'CONFIRMATION_ERROR',
      message:
        errorDesc ||
        'Email verification link is invalid or could not be processed. Please request a new confirmation email.',
      cleanedSearch: nextSearch ? `?${nextSearch}` : '',
      cleanedHash: nextHash ? `#${nextHash}` : '',
      shouldCleanUrl: true,
    };
  }

  const cbType = (hashParams.get('type') || searchParams.get('type') || '').toLowerCase();
  const hasTokenOrCode =
    Boolean(hashParams.get('access_token')) || Boolean(searchParams.get('code'));
  if ((cbType === 'signup' || cbType === 'email') && hasTokenOrCode) {
    return {
      status: 'confirmed',
      message: 'Your email address has been confirmed! Completing sign-in...',
      shouldCleanUrl: false,
    };
  }

  const msgParam = (hashParams.get('message') || searchParams.get('message') || '').trim();
  if (msgParam && msgParam.toLowerCase().includes('confirm')) {
    searchParams.delete('message');
    hashParams.delete('message');
    const nextSearch = searchParams.toString();
    const nextHash = hashParams.toString();
    return {
      status: 'confirmed',
      message: msgParam,
      cleanedSearch: nextSearch ? `?${nextSearch}` : '',
      cleanedHash: nextHash ? `#${nextHash}` : '',
      shouldCleanUrl: true,
    };
  }

  return { status: 'none' };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDateLabel(raw?: string): string {
  if (!raw) return 'Just now';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function mapServerDocumentToItem(raw: any): DocumentItem {
  if (!raw) {
    return {
      id: '',
      notebookId: '',
      name: 'Document',
      size: '0 KB',
      pages: 1,
      uploadDate: 'Just now',
      status: 'UPLOADED',
      extractedChunksCount: 0,
    };
  }

  const sizeLabel =
    typeof raw.size === 'string'
      ? raw.size
      : formatBytes(Number(raw.fileSize || raw.file_size || 0));

  const pages = Number(raw.pages || raw.totalPages || raw.total_pages || 1);
  const processedPages = Number(raw.processedPages ?? raw.processed_pages ?? 0);
  const chunkCount = Number(
    raw.extractedChunksCount ?? raw.chunkCount ?? raw.chunk_count ?? 0
  );

  return {
    id: raw.id,
    notebookId: raw.notebookId || raw.notebook_id || '',
    name: raw.name || raw.originalFileName || raw.original_file_name || 'Document',
    size: sizeLabel,
    pages,
    processedPages,
    uploadDate: formatDateLabel(raw.uploadDate || raw.upload_date),
    status: raw.status || 'UPLOADED',
    extractedChunksCount: chunkCount,
    currentStage: raw.currentStage || raw.current_stage,
    progress: typeof raw.progress === 'number' ? raw.progress : undefined,
    message: raw.message,
    error: raw.error ?? null,
    metrics: raw.metrics,
    previewSnippet:
      raw.previewSnippet ||
      (raw.status === 'COMPLETED'
        ? `Indexed ${chunkCount} vector chunks across ${pages} pages in PostgreSQL + pgvector.`
        : raw.message || 'Document stored securely in private Supabase Storage.'),
  };
}

function mapServerNotebook(raw: any): Notebook {
  const docs = Array.isArray(raw.documents) ? raw.documents.map(mapServerDocumentToItem) : [];
  return {
    id: raw.id,
    title: raw.title || 'Untitled Notebook',
    code: raw.code || '',
    description: raw.description || '',
    iconName: raw.iconName || raw.icon_name || 'BookOpen',
    accentColor: raw.accentColor || raw.accent_color || '#2563EB',
    documentsCount: typeof raw.documentsCount === 'number' ? raw.documentsCount : docs.length,
    progress: Number(raw.progress || 0),
    lastStudied: raw.lastStudied || raw.last_studied || 'Just now',
    documents: docs,
  };
}

class ApiService {
  private accessToken: string | null = null;
  private profile: StudentProfile | null = null;
  private notebooks: Notebook[] = [];
  private chatsByNotebook: Record<string, ChatMessage[]> = {};
  private chatSummaries: Record<string, NotebookChatSummary> = {};
  private docSummaries: Record<string, DocumentSummary> = {};
  private examResults: ExamResult[] = [];
  private recentActivity: RecentActivityItem[] = [];
  private analyticsCache: AnalyticsSummaryResponse | null = null;
  private bootstrapPromise: Promise<void> | null = null;
  private refreshPromise: Promise<string | null> | null = null;
  private activeLoginInProgress: boolean = false;

  constructor() {
    this.scrubLegacyLocalAuthAndData();
  }

  private scrubLegacyLocalAuthAndData(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (
          k &&
          k !== 'study_ai_theme' &&
          k !== STORAGE_KEYS.REMEMBER_EMAIL &&
          k !== STORAGE_KEYS.LOCAL_SESSION_TOKEN &&
          k !== 'studyai_supabase_auth' &&
          (k.startsWith('studyai_') || k.startsWith('study_ai_'))
        ) {
          keysToRemove.push(k);
        }
      }
      keysToRemove.forEach((k) => localStorage.removeItem(k));
    } catch {
      // Ignore storage access errors
    }
  }

  private getStoredLocalToken(): string | null {
    try {
      return typeof window !== 'undefined' && window.localStorage
        ? localStorage.getItem(STORAGE_KEYS.LOCAL_SESSION_TOKEN)
        : null;
    } catch {
      return null;
    }
  }

  private setStoredLocalToken(token: string | null): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      if (token) {
        localStorage.setItem(STORAGE_KEYS.LOCAL_SESSION_TOKEN, token);
      } else {
        localStorage.removeItem(STORAGE_KEYS.LOCAL_SESSION_TOKEN);
      }
    } catch {
      // ignore
    }
  }

  private clearInMemoryCaches(): void {
    this.accessToken = null;
    this.profile = null;
    this.notebooks = [];
    this.chatsByNotebook = {};
    this.chatSummaries = {};
    this.docSummaries = {};
    this.examResults = [];
    this.recentActivity = [];
    this.analyticsCache = null;
    this.bootstrapPromise = null;
  }

  private async refreshAccessTokenSingleFlight(): Promise<string | null> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      try {
        if (!isSupabaseClientConfigured()) return null;
        const supabase = getSupabaseClient();
        const { data: refreshed, error } = await supabase.auth.refreshSession();
        if (error || !refreshed.session?.access_token) {
          this.clearInMemoryCaches();
          try {
            await supabase.auth.signOut({ scope: 'local' });
          } catch {
            // ignore local signOut cleanup errors
          }
          return null;
        }
        this.accessToken = refreshed.session.access_token;
        return this.accessToken;
      } catch {
        this.clearInMemoryCaches();
        return null;
      } finally {
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  private async getValidAccessToken(): Promise<string> {
    if (!isSupabaseClientConfigured()) {
      const localToken = this.accessToken || this.getStoredLocalToken();
      if (!localToken) {
        throw new ApiError('Please sign in to your StudyAI account.', 'AUTH_REQUIRED', false, 401);
      }
      this.accessToken = localToken;
      return localToken;
    }

    const supabase = getSupabaseClient();
    const { data, error } = await supabase.auth.getSession();
    if (error || !data.session?.access_token) {
      this.accessToken = null;
      throw new ApiError('Your session has expired. Please sign in again.', 'AUTH_REQUIRED', false, 401);
    }

    const expiresAtMs = (data.session.expires_at ?? 0) * 1000;
    if (expiresAtMs > 0 && expiresAtMs <= Date.now() + 30_000) {
      const refreshedToken = await this.refreshAccessTokenSingleFlight();
      if (!refreshedToken) {
        throw new ApiError('Your session has expired. Please sign in again.', 'AUTH_REQUIRED', false, 401);
      }
      return refreshedToken;
    }

    this.accessToken = data.session.access_token;
    return this.accessToken;
  }

  async authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const token = await this.getValidAccessToken();
    const headers = new Headers(init.headers || {});
    headers.set('Authorization', `Bearer ${token}`);

    let res = await fetch(input, { ...init, headers });

    // If token was invalidated just before request, coalesce refresh and retry once
    if (res.status === 401 && isSupabaseClientConfigured()) {
      const refreshedToken = await this.refreshAccessTokenSingleFlight();
      if (refreshedToken) {
        headers.set('Authorization', `Bearer ${refreshedToken}`);
        res = await fetch(input, { ...init, headers });
      }
    }

    return res;
  }

  private async parseErrorResponse(res: Response, defaultMessage: string): Promise<ApiError> {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    let rawBody = '';
    try {
      rawBody = await res.text();
    } catch {
      rawBody = '';
    }

    if (rawBody) {
      try {
        const errJson = JSON.parse(rawBody);
        const message = errJson?.error || errJson?.message || defaultMessage;
        const code = typeof errJson?.code === 'string' ? errJson.code : undefined;
        const retryable =
          typeof errJson?.retryable === 'boolean'
            ? errJson.retryable
            : res.status >= 500 || res.status === 408 || res.status === 429;
        return new ApiError(message, code, retryable, res.status);
      } catch {
        // Non-JSON response body
      }
    }

    const looksLikeHtml =
      contentType.includes('text/html') || /^\s*<!doctype|^\s*<html/i.test(rawBody);
    if (res.ok && looksLikeHtml) {
      return new ApiError(
        `${defaultMessage} Server proxy returned an unexpected HTML page (HTTP ${res.status}). Please refresh and try again.`,
        'UNEXPECTED_HTML_RESPONSE',
        true,
        res.status
      );
    }

    return new ApiError(
      `${defaultMessage} (HTTP ${res.status})`,
      'HTTP_ERROR',
      res.status >= 500 || res.status === 408 || res.status === 429 || res.ok,
      res.status
    );
  }

  // ============================================================
  // AUTHENTICATION & SESSION HYDRATION (SUPABASE AUTH)
  // ============================================================

  isAuthenticated(): boolean {
    return Boolean(this.accessToken && this.profile);
  }

  getActiveUserId(): string {
    return this.profile?.id || '';
  }

  requireActiveUserId(): string {
    const uid = this.profile?.id?.trim();
    if (!uid) {
      throw new ApiError('Please sign in to your StudyAI account to continue.', 'AUTH_REQUIRED', false, 401);
    }
    return uid;
  }

  getProfile(): StudentProfile | null {
    return this.profile;
  }

  async getConfigurationStatus(): Promise<{
    clientConfigured: boolean;
    serverConfigured: boolean;
    localMode: boolean;
    missingClientVars: string[];
    missingServerVars: string[];
    databaseConnected: boolean;
  }> {
    const missingClientVars = getMissingClientEnvVars();
    const clientConfigured = missingClientVars.length === 0;

    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        const data = await res.json();
        const missingServerVars = Array.isArray(data.missingServerConfig)
          ? (data.missingServerConfig as string[])
          : [];
        return {
          clientConfigured,
          serverConfigured: Boolean(data.supabaseConfigured),
          localMode: Boolean(data.localMode),
          missingClientVars,
          missingServerVars,
          databaseConnected: Boolean(data.databaseConnected),
        };
      }
    } catch {
      // Backend health endpoint unreachable; fall back to client configuration check
    }

    return {
      clientConfigured,
      serverConfigured: false,
      localMode: false,
      missingClientVars,
      missingServerVars: [],
      databaseConnected: false,
    };
  }

  async initializeSession(): Promise<StudentProfile | null> {
    if (!isSupabaseClientConfigured()) {
      const localToken = this.getStoredLocalToken();
      if (!localToken) {
        this.clearInMemoryCaches();
        return null;
      }
      try {
        this.accessToken = localToken;
        await this.bootstrapUserData();
        return this.profile;
      } catch {
        this.setStoredLocalToken(null);
        this.clearInMemoryCaches();
        return null;
      }
    }

    try {
      const token = await this.getValidAccessToken();
      this.accessToken = token;
      await this.bootstrapUserData();
      return this.profile;
    } catch (err: any) {
      if (err?.statusCode === 401 || err?.code === 'INVALID_SESSION') {
        try {
          await getSupabaseClient().auth.signOut({ scope: 'local' });
        } catch {
          // ignore cleanup errors
        }
      }
      this.clearInMemoryCaches();
      return null;
    }
  }

  subscribeToAuthChanges(onChange: (profile: StudentProfile | null) => void): () => void {
    if (!isSupabaseClientConfigured()) {
      return () => {};
    }

    const supabase = getSupabaseClient();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (event === 'SIGNED_OUT' || !session?.access_token) {
        this.clearInMemoryCaches();
        onChange(null);
        return;
      }

      this.accessToken = session.access_token;
      if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
        // Avoid racing with an active authenticateUser() call that handles transition & error display directly
        if (event === 'SIGNED_IN' && this.activeLoginInProgress) {
          return;
        }
        try {
          await this.bootstrapUserData();
          onChange(this.profile);
        } catch (err) {
          console.warn('[Auth] Session sync warning:', err instanceof Error ? err.message : err);
        }
      }
    });

    return () => subscription.unsubscribe();
  }

  async bootstrapUserData(): Promise<void> {
    if (this.bootstrapPromise) {
      return this.bootstrapPromise;
    }

    this.bootstrapPromise = (async () => {
      console.info('[Auth] Calling /api/auth/me and loading workspace data...');
      const [meRes, nbRes, examsRes, actRes, analyticsRes] = await Promise.all([
        this.authFetch('/api/auth/me'),
        this.authFetch('/api/notebooks'),
        this.authFetch('/api/exams'),
        this.authFetch('/api/activity'),
        this.authFetch('/api/analytics?days=30'),
      ]);

      console.info('[Auth] /api/auth/me HTTP status:', meRes.status);
      if (!meRes.ok) {
        throw await this.parseErrorResponse(meRes, 'Failed to load authenticated student profile.');
      }

      const meData = await meRes.json();
      this.profile = meData.profile;

      if (nbRes.ok) {
        const nbData = await nbRes.json();
        this.notebooks = Array.isArray(nbData.notebooks)
          ? nbData.notebooks.map(mapServerNotebook)
          : [];
      }

      if (examsRes.ok) {
        const examData = await examsRes.json();
        this.examResults = Array.isArray(examData.exams) ? examData.exams : [];
      }

      if (actRes.ok) {
        const actData = await actRes.json();
        this.recentActivity = Array.isArray(actData.activity) ? actData.activity : [];
      }

      if (analyticsRes.ok) {
        try {
          const analyticsJson = await analyticsRes.json();
          this.analyticsCache = this.validateAnalyticsPayload(analyticsJson?.analytics);
        } catch {
          this.analyticsCache = null;
        }
      } else {
        this.analyticsCache = null;
      }

      console.info('[Auth] Dashboard initialization complete:', {
        hasProfile: Boolean(this.profile?.id),
        notebooksCount: this.notebooks.length,
      });
    })();

    try {
      await this.bootstrapPromise;
    } finally {
      this.bootstrapPromise = null;
    }
  }

  async authenticateUser(
    emailInput: string,
    passwordInput: string
  ): Promise<{
    success: boolean;
    error?: string;
    code?: 'EMAIL_NOT_CONFIRMED' | 'INVALID_CREDENTIALS' | 'BACKEND_ERROR' | 'CONFIG_ERROR';
    profile?: StudentProfile;
  }> {
    const email = (emailInput || '').trim().toLowerCase();
    const password = passwordInput || '';

    if (!email) return { success: false, error: 'Email address is required.' };
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return { success: false, error: 'Please enter a valid email address (e.g., student@university.edu).' };
    }
    if (!password) return { success: false, error: 'Password is required.' };

    if (!isSupabaseClientConfigured()) {
      this.activeLoginInProgress = true;
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.token) {
          return {
            success: false,
            code:
              data?.code === 'SUPABASE_NOT_CONFIGURED'
                ? 'CONFIG_ERROR'
                : data?.code === 'INVALID_CREDENTIALS'
                ? 'INVALID_CREDENTIALS'
                : 'BACKEND_ERROR',
            error: data?.error || 'Invalid email or password.',
          };
        }
        this.accessToken = data.token;
        this.setStoredLocalToken(data.token);
        await this.bootstrapUserData();
        return { success: true, profile: this.profile || data.profile };
      } catch (err: any) {
        return {
          success: false,
          code: 'BACKEND_ERROR',
          error: err?.message || 'Unable to reach authentication service.',
        };
      } finally {
        this.activeLoginInProgress = false;
      }
    }

    this.activeLoginInProgress = true;
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });

      console.info('[Auth] Supabase signInWithPassword result:', {
        accepted: !error,
        hasSession: Boolean(data?.session),
        hasAccessToken: Boolean(data?.session?.access_token),
        errorCode: error?.code || null,
      });

      if (error) {
        const msg = (error.message || '').toLowerCase();
        if (msg.includes('email not confirmed') || error.code === 'email_not_confirmed') {
          return {
            success: false,
            code: 'EMAIL_NOT_CONFIRMED',
            error: 'Your email address is not confirmed yet. Please click the verification link sent to your inbox, or resend the confirmation email below.',
          };
        }
        if (msg.includes('invalid login credentials') || error.code === 'invalid_credentials') {
          return {
            success: false,
            code: 'INVALID_CREDENTIALS',
            error: 'Invalid email or password. If you have not created an account in this Supabase project yet, register first.',
          };
        }
        return {
          success: false,
          error: error.message || 'Authentication failed.',
        };
      }

      if (!data.session?.access_token) {
        return {
          success: false,
          code: 'EMAIL_NOT_CONFIRMED',
          error: 'Please confirm your email address before signing in.',
        };
      }

      this.accessToken = data.session.access_token;

      try {
        await this.bootstrapUserData();
      } catch (bootstrapErr: any) {
        console.error('[Auth] Backend bootstrap failed after Supabase login:', {
          statusCode: bootstrapErr?.statusCode || null,
          code: bootstrapErr?.code || null,
          message: bootstrapErr?.message || 'Unknown error',
        });
        return {
          success: false,
          code: 'BACKEND_ERROR',
          error:
            bootstrapErr?.message ||
            'Signed in to Supabase Auth, but failed to load your profile from the backend database.',
        };
      }

      if (!this.profile) {
        return {
          success: false,
          code: 'BACKEND_ERROR',
          error: 'Unable to load student profile after sign-in.',
        };
      }

      return { success: true, profile: this.profile };
    } catch (err: any) {
      console.error('[Auth] Unexpected login exception:', err?.message || err);
      return {
        success: false,
        error: err?.message || 'Unable to reach authentication service.',
      };
    } finally {
      this.activeLoginInProgress = false;
    }
  }

  consumeAuthCallbackState(): AuthCallbackResult {
    if (typeof window === 'undefined' || !window.location) {
      return { status: 'none' };
    }

    const result = parseSupabaseCallbackParams(
      window.location.search || '',
      window.location.hash || ''
    );

    if (result.shouldCleanUrl && window.history?.replaceState) {
      const cleanUrl = `${window.location.pathname}${result.cleanedSearch ?? ''}${result.cleanedHash ?? ''}`;
      window.history.replaceState(null, '', cleanUrl);
    }

    return result;
  }

  async resendConfirmationEmail(emailInput: string): Promise<{ success: boolean; error?: string }> {
    const email = (emailInput || '').trim().toLowerCase();
    if (!email) {
      return { success: false, error: 'Please enter your email address first.' };
    }
    if (!isSupabaseClientConfigured()) {
      return { success: false, error: 'Supabase authentication is not configured.' };
    }

    try {
      const supabase = getSupabaseClient();
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email,
        options: {
          emailRedirectTo: getSafeBrowserOrigin(),
        },
      });
      if (error) {
        return { success: false, error: error.message || 'Failed to resend confirmation email.' };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to resend confirmation email.' };
    }
  }

  async registerUser(data: {
    name: string;
    email: string;
    password: string;
    degree?: string;
    semester?: string;
    university?: string;
  }): Promise<{
    success: boolean;
    error?: string;
    profile?: StudentProfile;
    needsEmailVerification?: boolean;
    alreadyRegistered?: boolean;
    message?: string;
  }> {
    const name = (data.name || '').trim();
    const email = (data.email || '').trim().toLowerCase();
    const password = data.password || '';

    if (!name || name.length < 2) {
      return { success: false, error: 'Full name must be at least 2 characters.' };
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      return { success: false, error: 'Please enter a valid email address format.' };
    }
    if (!password || password.length < 6) {
      return { success: false, error: 'Password must be at least 6 characters long.' };
    }

    if (!isSupabaseClientConfigured()) {
      try {
        const res = await fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            email,
            password,
            degree: data.degree || 'Master of Computer Applications (MCA)',
            semester: data.semester || 'Semester II',
            university: data.university || 'Department of Computer Science',
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.token) {
          return {
            success: false,
            alreadyRegistered: Boolean(resData?.alreadyRegistered),
            error: resData?.error || 'Registration failed.',
          };
        }
        this.accessToken = resData.token;
        this.setStoredLocalToken(resData.token);
        await this.bootstrapUserData();
        return { success: true, profile: this.profile || resData.profile };
      } catch (err: any) {
        return {
          success: false,
          error: err?.message || 'Unable to register student account.',
        };
      }
    }

    const initials =
      name
        .split(' ')
        .filter(Boolean)
        .map((part) => part[0])
        .join('')
        .slice(0, 2)
        .toUpperCase() || 'ST';

    try {
      const supabase = getSupabaseClient();
      const { data: authData, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: getSafeBrowserOrigin(),
          data: {
            name,
            avatar: initials,
            degree: data.degree || 'Master of Computer Applications (MCA)',
            semester: data.semester || 'Semester II',
            university: data.university || 'Department of Computer Science',
          },
        },
      });

      if (error) {
        return { success: false, error: error.message || 'Registration failed.' };
      }

      // Supabase returns empty identities array when email is already registered & confirmed
      if (Array.isArray(authData.user?.identities) && authData.user.identities.length === 0) {
        return {
          success: false,
          alreadyRegistered: true,
          error: `An account with ${email} is already registered. Please sign in or use Forgot Password.`,
        };
      }

      if (!authData.session?.access_token) {
        return {
          success: true,
          needsEmailVerification: true,
          message: `Account created for ${email}. Please check your inbox and click the confirmation link to activate your account, then sign in.`,
        };
      }

      this.accessToken = authData.session.access_token;
      await this.bootstrapUserData();

      return {
        success: true,
        profile: this.profile || undefined,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Unable to register student account.',
      };
    }
  }

  async requestPasswordReset(emailInput: string): Promise<{ success: boolean; error?: string }> {
    const email = (emailInput || '').trim().toLowerCase();
    if (!email) {
      return { success: false, error: 'Please enter your student email address.' };
    }
    if (!isSupabaseClientConfigured()) {
      return {
        success: false,
        error: 'Password reset emails require Supabase Auth. In Local Mode, sign in with demo@studyai.edu / demo123 or create a new account.',
      };
    }

    try {
      const supabase = getSupabaseClient();
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: typeof window !== 'undefined' ? window.location.origin : undefined,
      });
      if (error) {
        return { success: false, error: error.message };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to send password reset email.' };
    }
  }

  getRememberedEmail(): string {
    try {
      return localStorage.getItem(STORAGE_KEYS.REMEMBER_EMAIL) || '';
    } catch {
      return '';
    }
  }

  setRememberedEmail(email: string, remember: boolean): void {
    try {
      if (remember && email.trim()) {
        localStorage.setItem(STORAGE_KEYS.REMEMBER_EMAIL, email.trim());
      } else {
        localStorage.removeItem(STORAGE_KEYS.REMEMBER_EMAIL);
      }
    } catch {
      // ignore
    }
  }

  async logout(): Promise<void> {
    const token = this.accessToken || this.getStoredLocalToken();
    this.setStoredLocalToken(null);
    this.clearInMemoryCaches();
    if (!isSupabaseClientConfigured()) {
      if (token) {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
      }
      return;
    }
    try {
      const supabase = getSupabaseClient();
      await supabase.auth.signOut();
    } catch (err) {
      console.warn('Sign out warning:', err);
    }
  }

  async updateProfile(profileUpdates: Partial<StudentProfile>): Promise<StudentProfile> {
    const res = await this.authFetch('/api/auth/me', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: profileUpdates.name,
        degree: profileUpdates.degree,
        semester: profileUpdates.semester,
        university: profileUpdates.university,
        avatar: profileUpdates.avatar,
      }),
    });

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to update profile.');
    }

    const data = await res.json();
    this.profile = data.profile;
    return data.profile;
  }

  // ============================================================
  // NOTEBOOKS (BACKED BY POSTGRESQL)
  // ============================================================

  getNotebooks(): Notebook[] {
    return this.notebooks;
  }

  getNotebookById(id: string): Notebook | undefined {
    return this.notebooks.find((nb) => nb.id === id);
  }

  async refreshNotebooks(): Promise<Notebook[]> {
    const res = await this.authFetch('/api/notebooks');
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to refresh notebooks.');
    }
    const data = await res.json();
    this.notebooks = Array.isArray(data.notebooks)
      ? data.notebooks.map(mapServerNotebook)
      : [];
    return this.notebooks;
  }

  async createNotebook(
    titleOrData: string | { title: string; code?: string; description?: string },
    description?: string,
    code?: string
  ): Promise<Notebook> {
    const title = typeof titleOrData === 'string' ? titleOrData : titleOrData.title;
    const finalCode = typeof titleOrData === 'string' ? code : titleOrData.code;
    const finalDesc = typeof titleOrData === 'string' ? description : titleOrData.description;

    const res = await this.authFetch('/api/notebooks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        code: finalCode,
        description: finalDesc,
      }),
    });

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to create notebook.');
    }

    const data = await res.json();
    const created = mapServerNotebook(data.notebook);
    this.notebooks = [created, ...this.notebooks.filter((n) => n.id !== created.id)];
    await this.fetchRecentActivity().catch(() => {});
    return created;
  }

  async deleteNotebook(id: string): Promise<void> {
    const res = await this.authFetch(`/api/notebooks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to delete notebook.');
    }

    this.notebooks = this.notebooks.filter((nb) => nb.id !== id);
    this.examResults = this.examResults.filter((ex) => ex.notebookId !== id);
    delete this.chatsByNotebook[id];
    delete this.chatSummaries[id];
    if (this.analyticsCache) {
      if (this.analyticsCache.filters.notebookId === id) {
        this.analyticsCache = null;
      } else {
        this.analyticsCache = {
          ...this.analyticsCache,
          notebooks: this.analyticsCache.notebooks.filter((nb) => nb.notebookId !== id),
          scoreProgression: this.analyticsCache.scoreProgression.filter((pt) => pt.notebookId !== id),
        };
      }
    }
    await this.fetchRecentActivity().catch(() => {});
  }

  // ============================================================
  // CHAT MESSAGES (BACKED BY POSTGRESQL)
  // ============================================================

  getChatMessages(notebookId: string): ChatMessage[] {
    return this.chatsByNotebook[notebookId] || [];
  }

  async fetchChatMessages(notebookId: string): Promise<ChatMessage[]> {
    const res = await this.authFetch(`/api/notebooks/${encodeURIComponent(notebookId)}/messages`);
    if (!res.ok) {
      if (res.status === 404) return [];
      throw await this.parseErrorResponse(res, 'Failed to load chat history.');
    }
    const data = await res.json();
    const rawList: any[] = Array.isArray(data.messages) ? data.messages : [];
    const list: ChatMessage[] = rawList.map((m) => ({
      ...m,
      persistenceStatus: 'saved' as const,
    }));
    list.sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
      const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
      if (ta && tb && ta !== tb) return ta - tb;
      return (a.id || '').localeCompare(b.id || '');
    });
    this.chatsByNotebook[notebookId] = list;
    return list;
  }

  async persistChatMessage(notebookId: string, message: ChatMessage): Promise<ChatMessage> {
    const res = await this.authFetch(`/api/notebooks/${encodeURIComponent(notebookId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to save chat message.');
    }
    const data = await res.json();
    const persisted: ChatMessage = {
      ...message,
      ...(data.message || {}),
      persistenceStatus: 'saved',
      persistenceError: undefined,
    };

    const current = this.chatsByNotebook[notebookId] || [];
    const idx = current.findIndex((m) => m.id === persisted.id);
    const updated =
      idx >= 0
        ? current.map((m, i) => (i === idx ? persisted : m))
        : [...current, persisted];

    updated.sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
      const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
      if (ta && tb && ta !== tb) return ta - tb;
      return (a.id || '').localeCompare(b.id || '');
    });
    this.chatsByNotebook[notebookId] = updated;
    return persisted;
  }

  async clearChatMessages(notebookId: string): Promise<void> {
    const res = await this.authFetch(`/api/notebooks/${encodeURIComponent(notebookId)}/messages`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to clear chat history.');
    }
    delete this.chatsByNotebook[notebookId];
    delete this.chatSummaries[notebookId];
  }

  // ============================================================
  // SMART SUMMARY SUITE (POSTGRESQL + GEMINI BACKEND)
  // ============================================================

  getNotebookChatSummary(notebookId: string): NotebookChatSummary | null {
    return this.chatSummaries[notebookId] || null;
  }

  saveNotebookChatSummary(summary: NotebookChatSummary): void {
    this.chatSummaries[summary.notebookId] = summary;
  }

  async fetchNotebookSummaries(notebookId: string): Promise<{
    chatSummary: NotebookChatSummary | null;
    documentSummaries: DocumentSummary[];
  }> {
    const res = await this.authFetch(`/api/summary/notebook/${encodeURIComponent(notebookId)}`);
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to load saved summaries.');
    }
    const data = await res.json();
    const nb = this.getNotebookById(notebookId);

    let chatSummary: NotebookChatSummary | null = null;
    if (data.chatSummary) {
      chatSummary = {
        notebookId,
        notebookTitle: nb?.title || data.chatSummary.notebookTitle || 'Course Notebook',
        summary: data.chatSummary.summary,
        generatedAt: data.chatSummary.generatedAt,
        messageCount: data.chatSummary.messageCount || 0,
        hasChat: true,
      };
      this.chatSummaries[notebookId] = chatSummary;
    }

    const documentSummaries: DocumentSummary[] = [];
    if (Array.isArray(data.documentSummaries)) {
      for (const d of data.documentSummaries) {
        const mapped: DocumentSummary = {
          documentId: d.documentId,
          notebookId: d.notebookId,
          fileName: d.originalFileName || d.fileName,
          summary: d.summary,
          generatedAt: d.generatedAt,
          pageCount: d.pageCount || 1,
          fileSize: d.fileSize,
          status: 'completed',
        };
        this.docSummaries[mapped.documentId] = mapped;
        documentSummaries.push(mapped);
      }
    }

    return { chatSummary, documentSummaries };
  }

  async fetchOrGenerateChatSummary(
    notebookId: string,
    history: ChatMessage[],
    notebookTitle: string = 'Course Notebook',
    forceRegenerate: boolean = false
  ): Promise<NotebookChatSummary> {
    const validHistory = history.filter((m) => m && m.text && m.text.trim().length > 0);

    if (validHistory.length === 0) {
      return {
        notebookId,
        notebookTitle,
        summary: `> **No Chat History Available**\n\nYou haven't started a conversation in **${notebookTitle}** yet. Ask questions in the AI Tutor chat workspace to build your study dialogue, and generate a comprehensive conversation summary anytime!`,
        generatedAt: new Date().toLocaleString(),
        messageCount: 0,
        hasChat: false,
      };
    }

    if (!forceRegenerate) {
      const cached = this.getNotebookChatSummary(notebookId);
      if (cached && cached.messageCount === validHistory.length && cached.hasChat) {
        return cached;
      }
    }

    const payload = {
      notebookId,
      notebookTitle,
      forceRegenerate,
      history: validHistory.map((m) => ({
        role: m.sender === 'user' ? 'user' : 'assistant',
        content: m.text,
        timestamp: m.timestamp,
      })),
    };

    let res: Response;
    try {
      res = await this.authFetch('/api/summary/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err: any) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(
        err?.message || 'Unable to connect to the summary server. Please check your connection and try again.',
        'NETWORK_ERROR',
        true
      );
    }

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to generate notebook chat summary.');
    }

    const data = await res.json();
    const summaryObj: NotebookChatSummary = {
      notebookId,
      notebookTitle,
      summary: data.summary,
      generatedAt: data.generatedAt || new Date().toLocaleString(),
      messageCount: data.messageCount || validHistory.length,
      hasChat: data.hasChat !== false,
    };
    this.saveNotebookChatSummary(summaryObj);
    return summaryObj;
  }

  getDocumentSummary(documentId: string): DocumentSummary | null {
    return this.docSummaries[documentId] || null;
  }

  saveDocumentSummary(summary: DocumentSummary): void {
    this.docSummaries[summary.documentId] = summary;
  }

  getAllDocumentSummaries(notebookId: string): Record<string, DocumentSummary> {
    const filtered: Record<string, DocumentSummary> = {};
    Object.entries(this.docSummaries).forEach(([docId, sum]) => {
      if (sum.notebookId === notebookId) {
        filtered[docId] = sum;
      }
    });
    return filtered;
  }

  async fetchOrGenerateDocumentSummary(
    documentId: string,
    notebookId: string,
    forceRegenerate: boolean = false
  ): Promise<DocumentSummary> {
    const targetNb = this.notebooks.find((n) => n.id === notebookId);
    const targetDoc = targetNb?.documents.find((d) => d.id === documentId);
    const fileName = targetDoc?.name || 'Document.pdf';
    const pageCount = targetDoc?.pages || 1;
    const fileSize = targetDoc?.size || '1.0 MB';

    if (!forceRegenerate) {
      const cached = this.getDocumentSummary(documentId);
      if (cached && cached.status === 'completed' && cached.summary && cached.summary.length > 50) {
        return cached;
      }
    }

    let res: Response;
    try {
      res = await this.authFetch('/api/summary/document', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          documentId,
          notebookId,
          forceRegenerate,
        }),
      });
    } catch (err: any) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(
        err?.message || 'Unable to connect to the summary server. Please check your connection and try again.',
        'NETWORK_ERROR',
        true
      );
    }

    if (!res.ok) {
      throw await this.parseErrorResponse(res, `Failed to generate summary for "${fileName}".`);
    }

    const data = await res.json();
    const isErrorStatus = data.status === 'error';
    const summaryObj: DocumentSummary = {
      documentId,
      notebookId,
      fileName: data.fileName || fileName,
      summary: data.summary || '',
      generatedAt: data.generatedAt || new Date().toLocaleString(),
      pageCount: data.pageCount || pageCount,
      fileSize,
      status: isErrorStatus ? 'error' : 'completed',
      error: data.error,
    };
    if (!isErrorStatus) {
      this.saveDocumentSummary(summaryObj);
    }
    return summaryObj;
  }

  // ============================================================
  // QUESTIONS & EXAMS (PERSISTED TO POSTGRESQL)
  // ============================================================

  async fetchNotebookQuestionTopics(notebookId: string, documentIds?: string[]): Promise<string[]> {
    if (!notebookId) return ['All Topics'];
    const query =
      documentIds && documentIds.length > 0
        ? `?documentIds=${encodeURIComponent(documentIds.join(','))}`
        : '';
    const res = await this.authFetch(`/api/questions/topics/${encodeURIComponent(notebookId)}${query}`);
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to load notebook topics.');
    }
    const data = await res.json();
    return Array.isArray(data.topics) && data.topics.length > 0 ? data.topics : ['All Topics'];
  }

  async generatePracticeQuestions(params: {
    notebookId: string;
    questionType?: QuestionType;
    difficulty?: QuestionDifficultyFilter;
    count?: number;
    topic?: string;
    chapterOrSection?: string;
    documentId?: string;
    documentIds?: string[];
    includeAnswers?: boolean;
    includeExplanations?: boolean;
    pageStart?: number;
    pageEnd?: number;
    saveSet?: boolean;
    title?: string;
  }): Promise<{
    questions: PracticeQuestion[];
    topics: string[];
    groundedDocumentCount: number;
    sourceDocuments: Array<{ id: string; originalFileName: string; totalPages: number }>;
    requestedCount: number;
    generatedCount: number;
    shortfallNotice?: string;
    savedSet?: QuestionSetRecord;
  }> {
    const res = await this.authFetch('/api/questions/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notebookId: params.notebookId,
        questionType: params.questionType || 'mcq',
        difficulty: params.difficulty || 'medium',
        count: params.count || 5,
        topic: params.topic || 'All Topics',
        ...(params.chapterOrSection?.trim() ? { chapterOrSection: params.chapterOrSection.trim() } : {}),
        ...(params.documentId ? { documentId: params.documentId } : {}),
        ...(params.documentIds && params.documentIds.length > 0 ? { documentIds: params.documentIds } : {}),
        includeAnswers: params.includeAnswers ?? true,
        includeExplanations: params.includeExplanations ?? true,
        ...(params.pageStart !== undefined ? { pageStart: params.pageStart } : {}),
        ...(params.pageEnd !== undefined ? { pageEnd: params.pageEnd } : {}),
        ...(params.saveSet !== undefined ? { saveSet: params.saveSet } : {}),
        ...(params.title?.trim() ? { title: params.title.trim() } : {}),
      }),
    });

    if (!res.ok) {
      throw await this.parseErrorResponse(
        res,
        'Failed to generate practice questions from your notebook documents.'
      );
    }

    const data = await res.json();
    const questions = Array.isArray(data.questions) ? (data.questions as PracticeQuestion[]) : [];
    const topics = Array.isArray(data.topics) && data.topics.length > 0 ? data.topics : ['All Topics'];

    if (questions.length === 0) {
      throw new ApiError(
        'No practice questions could be generated from your indexed notebook documents.',
        'EMPTY_QUESTIONS',
        true,
        502
      );
    }

    return {
      questions,
      topics,
      groundedDocumentCount: Number(data.groundedDocumentCount || 0),
      sourceDocuments: Array.isArray(data.sourceDocuments) ? data.sourceDocuments : [],
      requestedCount: Number(data.requestedCount || questions.length),
      generatedCount: Number(data.generatedCount || questions.length),
      shortfallNotice: typeof data.shortfallNotice === 'string' ? data.shortfallNotice : undefined,
      savedSet: data.savedSet as QuestionSetRecord | undefined,
    };
  }

  async fetchQuestionSets(notebookId: string): Promise<QuestionSetRecord[]> {
    if (!notebookId) return [];
    const res = await this.authFetch(`/api/questions/sets/${encodeURIComponent(notebookId)}`);
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to load saved question sets.');
    }
    const data = await res.json();
    return Array.isArray(data.questionSets) ? (data.questionSets as QuestionSetRecord[]) : [];
  }

  async fetchQuestionSet(setId: string): Promise<QuestionSetRecord> {
    const res = await this.authFetch(`/api/questions/set/${encodeURIComponent(setId)}`);
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to load saved question set.');
    }
    const data = await res.json();
    return data.questionSet as QuestionSetRecord;
  }

  async createQuestionSet(payload: {
    notebookId: string;
    title: string;
    sourceDocumentIds: string[];
    sourceDocumentNames: string[];
    topic: string;
    questionType: QuestionType;
    difficulty: QuestionDifficultyFilter;
    includeAnswers: boolean;
    questions: PracticeQuestion[];
  }): Promise<QuestionSetRecord> {
    const res = await this.authFetch('/api/questions/sets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to save question set.');
    }
    const data = await res.json();
    return data.questionSet as QuestionSetRecord;
  }

  async updateQuestionSet(
    setId: string,
    updates: {
      title?: string;
      topic?: string;
      includeAnswers?: boolean;
      questions?: PracticeQuestion[];
    }
  ): Promise<QuestionSetRecord> {
    const res = await this.authFetch(`/api/questions/sets/${encodeURIComponent(setId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to update saved question set.');
    }
    const data = await res.json();
    return data.questionSet as QuestionSetRecord;
  }

  async deleteQuestionSet(setId: string): Promise<string> {
    const res = await this.authFetch(`/api/questions/sets/${encodeURIComponent(setId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to delete saved question set.');
    }
    const data = await res.json();
    return String(data.deletedId || setId);
  }

  async submitExam(
    notebookId: string,
    questions: PracticeQuestion[],
    userAnswers: Record<number, number>,
    timeTakenSeconds: number
  ): Promise<ExamResult> {
    let correctCount = 0;
    let incorrectCount = 0;
    let skippedCount = 0;
    const topicStats: Record<string, { correct: number; total: number }> = {};

    const reviewQuestions = questions.map((rawQ, idx) => {
      const q = normalizeExamQuestion(rawQ);
      const selected = userAnswers[idx];
      const hasAnswered = selected !== undefined && selected !== null && Number.isInteger(selected);
      const correctIdx = resolveCorrectOptionIndex(q);
      const isCorrect = hasAnswered && correctIdx !== null && selected === correctIdx;

      if (!hasAnswered) skippedCount++;
      else if (isCorrect) correctCount++;
      else incorrectCount++;

      const topicKey = (q.topic || 'General').trim() || 'General';
      if (!topicStats[topicKey]) topicStats[topicKey] = { correct: 0, total: 0 };
      topicStats[topicKey].total += 1;
      if (isCorrect) topicStats[topicKey].correct += 1;

      return { question: q, selectedOption: hasAnswered ? selected : undefined, isCorrect };
    });

    const totalQuestions = questions.length;
    const percentage = totalQuestions > 0 ? Math.round((correctCount / totalQuestions) * 100) : 0;

    const topicPerformance = Object.keys(topicStats).map((topic) => {
      const { correct, total } = topicStats[topic];
      const pct = Math.round((correct / total) * 100);
      return {
        topic,
        score: correct,
        total,
        percentage: pct,
        status: (pct >= 75 ? 'strong' : pct < 70 ? 'weak' : 'moderate') as 'strong' | 'weak' | 'moderate',
      };
    });

    const strongTopics = topicPerformance.filter((t) => t.percentage >= 75).map((t) => t.topic);
    const weakTopics = topicPerformance.filter((t) => t.percentage < 70).map((t) => t.topic);

    const recommendation =
      weakTopics.length > 0
        ? `Revise ${weakTopics.join(' and ')} from your uploaded unit notes and attempt another practice exam.`
        : percentage >= 75
        ? 'Outstanding performance! You have mastered the key concepts in this unit.'
        : 'Solid progress! Review your missed answers below and take another practice test to solidify mastery.';

    const nb = this.getNotebookById(notebookId);
    const safeTimeSeconds = Math.max(1, Math.round(Number(timeTakenSeconds) || 1));
    const result: ExamResult = {
      examId: `exam_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      notebookId,
      notebookTitle: nb?.title || 'Course Practice Test',
      totalQuestions,
      correctCount,
      incorrectCount,
      skippedCount,
      percentage,
      timeTakenSeconds: safeTimeSeconds,
      topicPerformance,
      strongTopics,
      weakTopics,
      recommendation,
      reviewQuestions,
    };

    const res = await this.authFetch('/api/exams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(result),
    });

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to save exam result.');
    }

    const saved = await res.json();
    const persistedResult: ExamResult = saved.exam || result;

    this.examResults = [persistedResult, ...this.examResults];
    this.notebooks = this.notebooks.map((n) =>
      n.id === notebookId
        ? { ...n, progress: Math.min(100, Math.max(n.progress, percentage)), lastStudied: 'Just now' }
        : n
    );
    await this.fetchRecentActivity().catch(() => {});

    return persistedResult;
  }

  getUserExamResults(): ExamResult[] {
    return this.examResults;
  }

  getCachedAnalytics(): AnalyticsSummaryResponse | null {
    return this.analyticsCache;
  }

  private validateAnalyticsPayload(raw: any): AnalyticsSummaryResponse {
    if (
      !raw ||
      typeof raw !== 'object' ||
      !raw.overview ||
      typeof raw.overview !== 'object' ||
      !raw.questionBank ||
      typeof raw.questionBank !== 'object' ||
      !raw.topicMastery ||
      typeof raw.topicMastery !== 'object'
    ) {
      throw new ApiError('Received an invalid analytics response from the server.', 'INVALID_ANALYTICS_PAYLOAD', true);
    }

    const daysRaw = Number(raw.filters?.days);
    const days: AnalyticsTimeframeDays = daysRaw === 7 || daysRaw === 14 ? daysRaw : 30;

    return {
      filters: {
        notebookId: typeof raw.filters?.notebookId === 'string' ? raw.filters.notebookId : null,
        notebookTitle: typeof raw.filters?.notebookTitle === 'string' ? raw.filters.notebookTitle : null,
        days,
      },
      overview: {
        totalNotebooks: Number(raw.overview.totalNotebooks ?? 0),
        totalDocuments: Number(raw.overview.totalDocuments ?? 0),
        completedDocuments: Number(raw.overview.completedDocuments ?? 0),
        failedDocuments: Number(raw.overview.failedDocuments ?? 0),
        processingDocuments: Number(raw.overview.processingDocuments ?? 0),
        totalSavedQuestionSets: Number(raw.overview.totalSavedQuestionSets ?? 0),
        totalQuestionsInSavedSets: Number(raw.overview.totalQuestionsInSavedSets ?? 0),
        totalExamsAttempted: Number(raw.overview.totalExamsAttempted ?? 0),
        averageExamScore:
          raw.overview.averageExamScore === null || raw.overview.averageExamScore === undefined
            ? null
            : Number(raw.overview.averageExamScore),
        highestExamScore:
          raw.overview.highestExamScore === null || raw.overview.highestExamScore === undefined
            ? null
            : Number(raw.overview.highestExamScore),
        lowestExamScore:
          raw.overview.lowestExamScore === null || raw.overview.lowestExamScore === undefined
            ? null
            : Number(raw.overview.lowestExamScore),
        totalQuestionsAnswered: Number(raw.overview.totalQuestionsAnswered ?? 0),
        totalCorrectAnswers: Number(raw.overview.totalCorrectAnswers ?? 0),
        totalIncorrectAnswers: Number(raw.overview.totalIncorrectAnswers ?? 0),
        totalSkippedQuestions: Number(raw.overview.totalSkippedQuestions ?? 0),
        totalExamTimeSeconds: Number(raw.overview.totalExamTimeSeconds ?? 0),
      },
      questionBank: {
        savedSetCount: Number(raw.questionBank.savedSetCount ?? 0),
        totalSavedQuestions: Number(raw.questionBank.totalSavedQuestions ?? 0),
        byType: raw.questionBank.byType && typeof raw.questionBank.byType === 'object' ? raw.questionBank.byType : {},
        byDifficulty:
          raw.questionBank.byDifficulty && typeof raw.questionBank.byDifficulty === 'object'
            ? raw.questionBank.byDifficulty
            : {},
      },
      scoreProgression: Array.isArray(raw.scoreProgression) ? raw.scoreProgression : [],
      topicMastery: {
        all: Array.isArray(raw.topicMastery.all) ? raw.topicMastery.all : [],
        strong: Array.isArray(raw.topicMastery.strong) ? raw.topicMastery.strong : [],
        moderate: Array.isArray(raw.topicMastery.moderate) ? raw.topicMastery.moderate : [],
        weak: Array.isArray(raw.topicMastery.weak) ? raw.topicMastery.weak : [],
      },
      activityTrend: Array.isArray(raw.activityTrend) ? raw.activityTrend : [],
      notebooks: Array.isArray(raw.notebooks) ? raw.notebooks : [],
      generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : new Date().toISOString(),
    };
  }

  async fetchAnalytics(
    filters?: { notebookId?: string; days?: AnalyticsTimeframeDays },
    signal?: AbortSignal
  ): Promise<AnalyticsSummaryResponse> {
    this.requireActiveUserId();
    const params = new URLSearchParams();
    if (filters?.notebookId && filters.notebookId.trim()) {
      params.set('notebookId', filters.notebookId.trim());
    }
    if (filters?.days === 7 || filters?.days === 14 || filters?.days === 30) {
      params.set('days', String(filters.days));
    }

    const query = params.toString();
    const url = query ? `/api/analytics?${query}` : '/api/analytics';
    const res = await this.authFetch(url, { signal });

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to load learning analytics.');
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      throw await this.parseErrorResponse(res, 'Learning analytics endpoint returned an unexpected response.');
    }

    const data = await res.json();
    const validated = this.validateAnalyticsPayload(data?.analytics);

    if (!filters?.notebookId && (!filters?.days || filters.days === 30)) {
      this.analyticsCache = validated;
    }

    return validated;
  }

  // ============================================================
  // ACTIVITY & ANALYTICS
  // ============================================================

  getRecentActivity(): RecentActivityItem[] {
    return this.recentActivity;
  }

  async fetchRecentActivity(): Promise<RecentActivityItem[]> {
    const res = await this.authFetch('/api/activity');
    if (res.ok) {
      const data = await res.json();
      this.recentActivity = Array.isArray(data.activity) ? data.activity : [];
    }
    return this.recentActivity;
  }

  async clearRecentActivity(): Promise<void> {
    const res = await this.authFetch('/api/activity', { method: 'DELETE' });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to clear recent activity.');
    }
    this.recentActivity = [];
  }

  // ============================================================
  // DOCUMENT UPLOAD, STORAGE SIGNED URLS, RETRY & VECTOR RAG
  // ============================================================

  private async computeFileSha256Hex(file: File): Promise<string | undefined> {
    try {
      if (typeof window === 'undefined' || !window.crypto?.subtle) {
        return undefined;
      }
      const buffer = await file.arrayBuffer();
      const digest = await window.crypto.subtle.digest('SHA-256', buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      return undefined;
    }
  }

  async uploadDocumentToBackend(
    file: File,
    notebookId: string,
    onStatusUpdate?: (status: {
      stage: string;
      progress: number;
      message: string;
      totalPages?: number;
      chunkCount?: number;
      status: string;
      metrics?: any;
      error?: string | null;
    }) => void,
    signal?: AbortSignal
  ): Promise<{ documentId: string; document: DocumentItem }> {
    this.requireActiveUserId();

    if (onStatusUpdate) {
      onStatusUpdate({
        stage: 'Preparing secure upload',
        progress: 8,
        message: 'Checking file fingerprint and preparing storage transfer...',
        status: 'UPLOADING',
      });
    }

    const fileHash = await this.computeFileSha256Hex(file);
    if (signal?.aborted) {
      throw new DOMException('Upload aborted by user', 'AbortError');
    }

    let uploadData: any = null;
    let useLegacyMultipartFallback = false;

    if (isSupabaseClientConfigured()) {
      const urlRes = await this.authFetch('/api/documents/upload-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notebookId,
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
          fileHash,
        }),
        signal,
      });

      if (!urlRes.ok) {
        throw await this.parseErrorResponse(urlRes, 'Unable to initialize document upload.');
      }

      const urlPayload = await urlRes.json().catch(() => null);
      if (urlPayload?.documentId && urlPayload?.alreadyUploaded) {
        uploadData = urlPayload;
      } else if (urlPayload?.directUploadSupported && urlPayload?.signedUrl && urlPayload?.token) {
        if (onStatusUpdate) {
          onStatusUpdate({
            stage: 'Uploading directly to private storage',
            progress: 14,
            message: 'Streaming file directly to private Supabase Storage...',
            status: 'UPLOADING',
          });
        }

        const supabase = getSupabaseClient();
        const { error: storageUploadError } = await supabase.storage
          .from(urlPayload.bucket || 'studyai-documents')
          .uploadToSignedUrl(urlPayload.storagePath, urlPayload.token, file, {
            contentType: file.type || 'application/octet-stream',
          });

        if (signal?.aborted) {
          throw new DOMException('Upload aborted by user', 'AbortError');
        }

        if (storageUploadError) {
          throw new ApiError(
            `Storage upload failed: ${storageUploadError.message || 'Could not upload file to bucket.'}`,
            'STORAGE_UPLOAD_ERROR',
            true
          );
        }

        if (onStatusUpdate) {
          onStatusUpdate({
            stage: 'Registering document & queuing pipeline',
            progress: 18,
            message: 'Verifying upload and starting document indexing...',
            status: 'UPLOADING',
          });
        }

        const regRes = await this.authFetch('/api/documents/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            documentId: urlPayload.documentId,
            notebookId,
            storagePath: urlPayload.storagePath,
            storageFileName: urlPayload.storageFileName,
            fileName: file.name,
            mimeType: file.type || 'application/octet-stream',
            fileSize: file.size,
            fileHash,
          }),
          signal,
        });

        if (!regRes.ok) {
          throw await this.parseErrorResponse(regRes, 'Failed to register uploaded document.');
        }

        uploadData = await regRes.json().catch(() => null);
      } else {
        useLegacyMultipartFallback = true;
      }
    } else {
      useLegacyMultipartFallback = true;
    }

    if (useLegacyMultipartFallback && !uploadData) {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('notebookId', notebookId);

      if (onStatusUpdate) {
        onStatusUpdate({
          stage: 'Uploading document to server',
          progress: 12,
          message: 'Streaming file to backend storage...',
          status: 'UPLOADING',
        });
      }

      let lastError: ApiError | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) {
          throw new DOMException('Upload aborted by user', 'AbortError');
        }
        try {
          const uploadRes = await this.authFetch('/api/documents/upload', {
            method: 'POST',
            body: formData,
            signal,
          });

          if (uploadRes.ok) {
            const rawText = await uploadRes.clone().text().catch(() => '');
            let parsedOk: any = null;
            if (rawText) {
              try {
                parsedOk = JSON.parse(rawText);
              } catch {
                parsedOk = null;
              }
            }
            if (parsedOk && typeof parsedOk === 'object' && parsedOk.documentId) {
              uploadData = parsedOk;
              break;
            }
          }

          lastError = await this.parseErrorResponse(uploadRes, 'Document upload failed.');
          if (!lastError.retryable || attempt === 1) {
            throw lastError;
          }
          await new Promise((r) => setTimeout(r, 600));
        } catch (err: any) {
          if (signal?.aborted || err?.name === 'AbortError') {
            throw new DOMException('Upload aborted by user', 'AbortError');
          }
          if (err instanceof ApiError && !err.retryable) {
            throw err;
          }
          lastError =
            err instanceof ApiError
              ? err
              : new ApiError(err?.message || 'Unable to reach document upload server.', 'NETWORK_ERROR', true);
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 600));
          }
        }
      }

      if (!uploadData && lastError) {
        throw lastError;
      }
    }

    if (!uploadData || !uploadData.documentId) {
      throw new ApiError('Document upload failed on the server. Please retry.', 'UPLOAD_FAILED', true);
    }

    const documentId = uploadData.documentId;

    // If synchronous processing already finished
    if (uploadData.status === 'COMPLETED' && uploadData.document) {
      const completedDoc = mapServerDocumentToItem(uploadData.document);
      if (onStatusUpdate) {
        onStatusUpdate({
          stage: completedDoc.currentStage || 'COMPLETED',
          progress: 100,
          message: completedDoc.message || 'Document indexed successfully.',
          totalPages: completedDoc.pages,
          chunkCount: completedDoc.extractedChunksCount,
          status: 'COMPLETED',
          metrics: completedDoc.metrics,
        });
      }
      this.appendDocumentToNotebook(notebookId, completedDoc);
      await this.fetchRecentActivity().catch(() => {});
      return { documentId, document: completedDoc };
    }

    if (onStatusUpdate) {
      const initialDoc = uploadData.document ? mapServerDocumentToItem(uploadData.document) : null;
      onStatusUpdate({
        stage: initialDoc?.currentStage || 'Document uploaded and queued',
        progress: typeof initialDoc?.progress === 'number' ? initialDoc.progress : 20,
        message: initialDoc?.message || 'File stored securely in private bucket. Processing job queued...',
        totalPages: initialDoc?.pages,
        chunkCount: initialDoc?.extractedChunksCount,
        status: initialDoc?.status || uploadData.status || 'UPLOADED',
        metrics: initialDoc?.metrics,
        error: initialDoc?.error,
      });
    }

    return this.pollDocumentStatus(documentId, notebookId, file.name, formatBytes(file.size), onStatusUpdate, signal);
  }

  private pollDocumentStatus(
    documentId: string,
    notebookId: string,
    fileName: string,
    fileSizeLabel: string,
    onStatusUpdate?: (status: any) => void,
    signal?: AbortSignal
  ): Promise<{ documentId: string; document: DocumentItem }> {
    return new Promise((resolve, reject) => {
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let consecutiveFailures = 0;
      const startedAt = Date.now();
      let lastProgressChangeAt = startedAt;
      let lastMarker = '';
      const STALL_TIMEOUT_MS = 180_000;
      const MAX_TOTAL_POLL_MS = 25 * 60 * 1000;

      const cleanup = () => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
      };

      const scheduleNext = (delayMs: number) => {
        if (signal?.aborted) {
          cleanup();
          reject(new DOMException('Upload aborted by user', 'AbortError'));
          return;
        }
        timerId = setTimeout(tick, delayMs);
      };

      const tick = async () => {
        if (signal?.aborted) {
          cleanup();
          reject(new DOMException('Upload aborted by user', 'AbortError'));
          return;
        }

        const now = Date.now();
        if (now - lastProgressChangeAt > STALL_TIMEOUT_MS || now - startedAt > MAX_TOTAL_POLL_MS) {
          cleanup();
          await this.refreshNotebooks().catch(() => {});
          reject(
            new ApiError(
              'Document processing stalled or timed out before completion. Please click Retry Indexing to resume.',
              'TIMEOUT',
              true,
              504
            )
          );
          return;
        }

        try {
          const statusRes = await this.authFetch(
            `/api/documents/${encodeURIComponent(documentId)}/status`,
            { signal }
          );

          let data: any = null;
          if (statusRes.ok) {
            const rawStatusText = await statusRes.clone().text().catch(() => '');
            if (rawStatusText) {
              try {
                data = JSON.parse(rawStatusText);
              } catch {
                data = null;
              }
            }
          }

          if (!statusRes.ok || !data || typeof data !== 'object' || !data.status) {
            consecutiveFailures++;
            const err = await this.parseErrorResponse(statusRes, 'Failed to read document processing status.');
            if (statusRes.status === 404 || statusRes.status === 401 || !err.retryable || consecutiveFailures >= 12) {
              cleanup();
              reject(err);
              return;
            }
            scheduleNext(1000);
            return;
          }

          consecutiveFailures = 0;

          const heartbeatMarker = data.job?.lockedAt || data.job?.updatedAt || '';
          const marker = `${data.status}|${data.progress}|${data.processed_pages}|${data.current_stage}|${data.chunk_count}|${data.message || ''}|${heartbeatMarker}`;
          if (marker !== lastMarker) {
            lastMarker = marker;
            lastProgressChangeAt = Date.now();
          }

          if (onStatusUpdate) {
            onStatusUpdate({
              stage: data.current_stage || data.status,
              progress: data.progress || 0,
              message: data.message || '',
              totalPages: data.total_pages,
              chunkCount: data.chunk_count,
              status: data.status,
              metrics: data.metrics,
              error: data.error,
            });
          }

          if (data.status === 'COMPLETED') {
            cleanup();
            const docItem: DocumentItem = {
              id: documentId,
              notebookId,
              name: fileName,
              size: fileSizeLabel,
              pages: data.total_pages || 1,
              uploadDate: 'Just now',
              status: 'COMPLETED',
              extractedChunksCount: data.chunk_count || 0,
              currentStage: data.current_stage,
              progress: 100,
              message: data.message,
              metrics: data.metrics,
              previewSnippet: `Indexed ${data.chunk_count} vector chunks across ${data.total_pages} pages in PostgreSQL + pgvector.`,
            };

            this.appendDocumentToNotebook(notebookId, docItem);
            await this.fetchRecentActivity().catch(() => {});
            resolve({ documentId, document: docItem });
            return;
          }

          if (data.status === 'FAILED') {
            cleanup();
            await this.refreshNotebooks().catch(() => {});
            reject(
              new ApiError(
                data.error || data.message || `Document ingestion failed for "${fileName}".`,
                'INGESTION_FAILED',
                true
              )
            );
            return;
          }

          scheduleNext(700);
        } catch (err: any) {
          if (signal?.aborted || err?.name === 'AbortError') {
            cleanup();
            reject(new DOMException('Upload aborted by user', 'AbortError'));
            return;
          }
          consecutiveFailures++;
          if (consecutiveFailures >= 12) {
            cleanup();
            reject(
              new ApiError(
                err?.message || 'Lost connection while checking document processing status. Please retry.',
                'NETWORK_ERROR',
                true
              )
            );
            return;
          }
          scheduleNext(1000);
        }
      };

      scheduleNext(300);
    });
  }

  appendDocumentToNotebook(notebookId: string, doc: DocumentItem): void {
    this.notebooks = this.notebooks.map((nb) => {
      if (nb.id === notebookId) {
        const filteredDocs = nb.documents.filter((d) => d.id !== doc.id);
        return {
          ...nb,
          documentsCount: filteredDocs.length + 1,
          lastStudied: 'Just now',
          documents: [doc, ...filteredDocs],
        };
      }
      return nb;
    });
  }

  async retryDocumentProcessing(documentId: string, notebookId: string): Promise<void> {
    const res = await this.authFetch(`/api/documents/${encodeURIComponent(documentId)}/retry`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to retry document processing.');
    }
    const targetNb = this.getNotebookById(notebookId);
    const doc = targetNb?.documents.find((d) => d.id === documentId);
    try {
      await this.pollDocumentStatus(
        documentId,
        notebookId,
        doc?.name || 'Document',
        doc?.size || '0 KB'
      );
    } finally {
      await this.refreshNotebooks().catch(() => {});
    }
  }

  async getDocumentDownloadUrl(documentId: string): Promise<{
    url: string;
    expiresInSeconds: number;
    fileName: string;
  }> {
    const res = await this.authFetch(`/api/documents/${encodeURIComponent(documentId)}/download-url`);
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Unable to generate secure download link.');
    }
    return await res.json();
  }

  async sendRAGQuery(
    notebookId: string,
    query: string,
    documentId?: string,
    history?: { role: 'user' | 'assistant'; content: string }[],
    scope?: 'auto' | 'sources' | 'general'
  ): Promise<{
    answer: string;
    sources: SourceReference[];
    isGrounded: boolean;
    retrievalScore: number;
    insufficientInfo: boolean;
    answerMode?: 'general' | 'document' | 'combined';
  }> {
    this.requireActiveUserId();
    let res: Response;
    try {
      res = await this.authFetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          notebookId,
          documentId,
          history,
          scope,
        }),
      });
    } catch (err: any) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(
        err?.message || 'Unable to connect to the StudyAI Tutor server. Please check your connection and try again.',
        'NETWORK_ERROR',
        true
      );
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw await this.parseErrorResponse(res, 'StudyAI Tutor returned an unexpected response.');
    }

    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'StudyAI Tutor failed to generate a response.');
    }

    const data = await res.json();
    const sources: SourceReference[] = (data.sources || []).map((s: any) => ({
      documentId: s.documentId,
      docName: s.docName,
      page: s.pageStart,
      pageEnd: s.pageEnd,
      section: s.section,
      snippet: s.snippet,
      score: s.score,
    }));

    return {
      answer: data.answer,
      sources,
      isGrounded: data.isGrounded,
      retrievalScore: data.retrievalScore || 0,
      insufficientInfo: data.insufficientInfo || false,
      answerMode: data.answerMode,
    };
  }

  async deleteDocumentFromBackend(documentId: string, notebookId: string): Promise<void> {
    const res = await this.authFetch(`/api/documents/${encodeURIComponent(documentId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to delete document.');
    }

    this.notebooks = this.notebooks.map((nb) => {
      if (nb.id === notebookId) {
        const remaining = nb.documents.filter((d) => d.id !== documentId);
        return {
          ...nb,
          documentsCount: remaining.length,
          documents: remaining,
        };
      }
      return nb;
    });
    delete this.docSummaries[documentId];
  }

  async fetchDocumentChunks(documentId: string): Promise<DocumentChunk[]> {
    try {
      const res = await this.authFetch(`/api/documents/${encodeURIComponent(documentId)}/chunks`);
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        return data.chunks || [];
      }
    } catch (e) {
      console.warn('Fetch document chunks failed:', e);
    }
    return [];
  }

  async clearAllData(): Promise<void> {
    const res = await this.authFetch('/api/documents/clear-all', { method: 'POST' });
    if (!res.ok) {
      throw await this.parseErrorResponse(res, 'Failed to wipe user account data.');
    }
    await this.logout();
  }
}

export const apiService = new ApiService();
