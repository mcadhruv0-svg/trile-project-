import { GoogleGenAI } from '@google/genai';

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

  constructor(message: string, statusCode: number, code: AIErrorCode, retryable: boolean) {
    super(message);
    this.name = 'AIServiceError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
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

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey: string | null = null;

function sanitizeGeminiKey(rawKey?: string): string {
  return (rawKey || '')
    .trim()
    .replace(/^["']+/, '')
    .replace(/["']+$/, '')
    .trim();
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
      true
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
      true
    );
  }

  if (
    status === 404 ||
    msg.includes('NOT_FOUND') ||
    lower.includes('not found')
  ) {
    return new AIServiceError(
      `Requested Gemini model was unavailable (${msg || 'not found'}). Retrying with fallback model.`,
      502,
      'GEMINI_UNAVAILABLE',
      true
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

  return new AIServiceError(
    `Gemini AI service is currently unavailable (${msg || 'upstream error'}). Please retry in a moment.`,
    502,
    'GEMINI_UNAVAILABLE',
    true
  );
}
