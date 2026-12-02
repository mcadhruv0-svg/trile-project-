import { GoogleGenAI } from '@google/genai';
import { config } from '../config';

export type AIErrorCode =
  | 'GEMINI_API_KEY_MISSING'
  | 'GEMINI_API_KEY_INVALID'
  | 'GEMINI_INVALID_REQUEST'
  | 'GEMINI_RATE_LIMIT'
  | 'GEMINI_TIMEOUT'
  | 'GEMINI_UNAVAILABLE';

export class AIServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: AIErrorCode;
  public readonly retryable: boolean;
  public readonly retryAfterMs?: number;

  constructor(
    message: string,
    statusCode: number,
    code: AIErrorCode,
    retryable: boolean,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'AIServiceError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export const GEMINI_TEXT_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
] as const;

export const GEMINI_OCR_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
] as const;

function parseModelChain(envValue: string, defaults: readonly string[]): string[] {
  const configured = (envValue || '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (configured.length === 0) {
    return [...defaults];
  }
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const model of [...configured, ...defaults]) {
    if (!seen.has(model)) {
      seen.add(model);
      merged.push(model);
    }
  }
  return merged;
}

export function getGeminiTextModels(): string[] {
  return parseModelChain(config.GEMINI_TEXT_MODELS_ENV, GEMINI_TEXT_MODELS);
}

export function getGeminiOcrModels(): string[] {
  return parseModelChain(config.GEMINI_OCR_MODELS_ENV, GEMINI_OCR_MODELS);
}

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey: string | null = null;

function sanitizeGeminiKey(rawKey?: string): string {
  const cleaned = (rawKey || '')
    .trim()
    .replace(/^["']+/, '')
    .replace(/["']+$/, '')
    .trim();
  if (
    !cleaned ||
    cleaned.toLowerCase() === 'undefined' ||
    cleaned.toLowerCase() === 'null'
  ) {
    return '';
  }
  return cleaned;
}

export function isGeminiConfigured(): boolean {
  const trimmedKey = sanitizeGeminiKey(process.env.GEMINI_API_KEY);
  return Boolean(trimmedKey && trimmedKey !== 'MY_GEMINI_API_KEY' && !trimmedKey.startsWith('YOUR_'));
}

export function parseRetryAfterMs(err: any): number | undefined {
  try {
    const rawHeader =
      typeof err?.headers?.get === 'function'
        ? err.headers.get('retry-after')
        : err?.headers?.['retry-after'] ??
          err?.response?.headers?.['retry-after'] ??
          err?.response?.headers?.get?.('retry-after');

    if (typeof rawHeader === 'string' && rawHeader.trim()) {
      const trimmed = rawHeader.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const secs = parseFloat(trimmed);
        if (Number.isFinite(secs) && secs > 0) {
          return Math.min(60_000, Math.round(secs * 1000));
        }
      }
      const dateMs = Date.parse(trimmed);
      if (!Number.isNaN(dateMs)) {
        const delta = dateMs - Date.now();
        if (delta > 0) {
          return Math.min(60_000, delta);
        }
      }
    }

    const msg = String(err?.message || '');
    const retryDelayMatch = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
    if (retryDelayMatch && retryDelayMatch[1]) {
      const secs = parseFloat(retryDelayMatch[1]);
      if (Number.isFinite(secs) && secs > 0) {
        return Math.min(60_000, Math.round(secs * 1000));
      }
    }
  } catch {
    // Ignore malformed Retry-After header
  }
  return undefined;
}

export function getRetryDelayMs(
  retryIndex: number,
  baseDelayMs: number = 1000,
  retryAfterMs?: number,
  maxDelayMs: number = 15_000
): number {
  const safeBase = Math.max(25, baseDelayMs);
  const expDelay = Math.min(maxDelayMs, safeBase * Math.pow(2, Math.max(0, retryIndex)));
  const jitter = Math.floor(Math.random() * Math.max(20, Math.round(expDelay * 0.3)));
  const computed = Math.min(maxDelayMs, expDelay + jitter);
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(maxDelayMs, Math.max(computed, retryAfterMs));
  }
  return computed;
}

export function getGeminiClientOrThrow(): GoogleGenAI {
  const trimmedKey = sanitizeGeminiKey(process.env.GEMINI_API_KEY);

  if (!trimmedKey || trimmedKey === 'MY_GEMINI_API_KEY' || trimmedKey.startsWith('YOUR_')) {
    throw new AIServiceError(
      'Gemini API key is missing or not configured on the server. Please configure GEMINI_API_KEY in server secrets and try again.',
      503,
      'GEMINI_API_KEY_MISSING',
      false
    );
  }

  if (!cachedClient || cachedApiKey !== trimmedKey) {
    try {
      cachedClient = new GoogleGenAI({
        apiKey: trimmedKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      cachedApiKey = trimmedKey;
    } catch (err: any) {
      throw new AIServiceError(
        `Failed to initialize Gemini AI client: ${err?.message || 'Configuration error'}`,
        503,
        'GEMINI_API_KEY_INVALID',
        false
      );
    }
  }

  return cachedClient;
}

export function getGeminiClientOptional(): GoogleGenAI | null {
  try {
    return getGeminiClientOrThrow();
  } catch {
    return null;
  }
}

export function classifyGeminiError(err: any): AIServiceError {
  if (err instanceof AIServiceError) {
    return err;
  }

  const msg = String(err?.message || err || '');
  const lower = msg.toLowerCase();
  const status = Number(err?.status || err?.statusCode || err?.code || 0);
  const retryAfterMs = parseRetryAfterMs(err);

  if (
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('aborted')
  ) {
    return new AIServiceError(
      'Gemini AI request timed out. Please retry your request.',
      504,
      'GEMINI_TIMEOUT',
      true,
      retryAfterMs
    );
  }

  const isExplicitHttpAuth =
    status === 401 ||
    status === 403 ||
    /\bHTTP\s*(?:401|403)\b/i.test(msg) ||
    /"(?:status|code)"\s*:\s*(?:401|403)\b/i.test(msg) ||
    /\[\s*(?:401|403)\s+[^\]]+\]/.test(msg);

  if (
    isExplicitHttpAuth ||
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('UNAUTHENTICATED') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('unauthenticated')
  ) {
    return new AIServiceError(
      'Gemini API authentication failed. Please check the server GEMINI_API_KEY configuration.',
      503,
      'GEMINI_API_KEY_INVALID',
      false
    );
  }

  if (
    status === 429 ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    /"(?:status|code)"\s*:\s*429\b/i.test(msg) ||
    /\bHTTP\s*429\b/i.test(msg) ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    return new AIServiceError(
      'Gemini AI rate limit reached. Please wait a few seconds and retry.',
      429,
      'GEMINI_RATE_LIMIT',
      true,
      retryAfterMs
    );
  }

  if (
    status === 404 ||
    msg.includes('NOT_FOUND') ||
    lower.includes('not found')
  ) {
    return new AIServiceError(
      `Requested Gemini model was unavailable (${msg || 'not found'}).`,
      404,
      'GEMINI_UNAVAILABLE',
      false
    );
  }

  if (
    status === 400 ||
    msg.includes('INVALID_ARGUMENT') ||
    (/"(?:status|code)"\s*:\s*400\b/i.test(msg) && lower.includes('invalid'))
  ) {
    return new AIServiceError(
      `Gemini AI rejected the request format (${msg || 'invalid argument'}).`,
      400,
      'GEMINI_INVALID_REQUEST',
      false
    );
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /"(?:status|code)"\s*:\s*(?:500|502|503|504)\b/i.test(msg) ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('INTERNAL') ||
    lower.includes('high demand') ||
    lower.includes('temporarily unavailable')
  ) {
    return new AIServiceError(
      `Gemini AI service is temporarily unavailable (${msg || `HTTP ${status || 503}`}). Please retry in a moment.`,
      status === 504 ? 504 : 503,
      status === 504 ? 'GEMINI_TIMEOUT' : 'GEMINI_UNAVAILABLE',
      true,
      retryAfterMs
    );
  }

  return new AIServiceError(
    `Gemini AI service is currently unavailable (${msg || 'upstream error'}). Please retry in a moment.`,
    502,
    'GEMINI_UNAVAILABLE',
    true,
    retryAfterMs
  );
}
