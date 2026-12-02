import 'dotenv/config';
import express from 'express';
import { config } from './config';
import { documentsRouter } from './api/documentsRoutes';
import { chatRouter } from './api/chatRoutes';
import { summaryRouter } from './api/summaryRoutes';
import { workspaceRouter } from './api/workspaceRoutes';
import { jobsRouter } from './api/jobsRoutes';
import { questionsRouter } from './api/questionsRoutes';
import { analyticsRouter } from './api/analyticsRoutes';
import {
  getMissingServerEnvVars,
  isLocalInMemoryMode,
  isSupabaseBackendConfigured,
  ServiceConfigError,
  testDatabaseConnection,
} from './db/supabaseClient';
import { isQStashDispatchEnabled } from './queue/jobQueueService';
import { isGeminiConfigured } from './services/aiClient';
import { createRateLimiter } from './middleware/rateLimitMiddleware';

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security headers (preserve iframe embed compatibility for AI Studio preview)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  next();
});

// Origin-aware CORS for local dev and deployed frontend origin
const allowedOrigins = new Set<string>(
  [
    config.APP_URL,
    ...config.CORS_ORIGIN.split(',').map((o) => o.trim()),
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ].filter(Boolean)
);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (allowedOrigins.has(origin) || (!config.IS_PRODUCTION && origin.startsWith('http://localhost:')))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// Body parsing (preserve rawBody for Upstash QStash webhook signature verification)
const jsonLimit = config.IS_VERCEL ? '4mb' : '10mb';
app.use(
  express.json({
    limit: jsonLimit,
    verify: (req: any, _res, buf) => {
      req.rawBody = buf.toString('utf-8');
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: jsonLimit }));

// Rate limiters for sensitive / expensive routes
const authLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 25, keyPrefix: 'auth' });
const aiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 40, keyPrefix: 'ai' });
const uploadLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 30, keyPrefix: 'upload' });

app.use(['/api/auth/login', '/api/auth/register'], authLimiter);
app.use(['/api/chat', '/api/summary', '/api/questions/generate'], aiLimiter);
app.use(['/api/documents/upload', '/api/documents/upload-url', '/api/documents/register'], uploadLimiter);

// Health Check (never exposes secrets)
app.get('/api/health', async (_req, res) => {
  const missingServerConfig = getMissingServerEnvVars();
  const configured = isSupabaseBackendConfigured();
  const localMode = isLocalInMemoryMode();
  const dbCheck = configured ? await testDatabaseConnection() : { ok: false, pgvectorEnabled: false };

  res.json({
    status: 'ok',
    service: 'StudyAI - Persistent PostgreSQL, Storage & RAG Backend',
    environment: config.IS_VERCEL ? 'vercel' : process.env.NODE_ENV || 'development',
    supabaseConfigured: configured,
    localMode,
    qstashConfigured: isQStashDispatchEnabled(),
    geminiConfigured: isGeminiConfigured(),
    missingServerConfig,
    databaseConnected: dbCheck.ok,
    pgvectorEnabled: dbCheck.pgvectorEnabled,
    timestamp: new Date().toISOString(),
  });
});

// Background Processing Queue Webhooks
app.use('/api/jobs', jobsRouter);

// Authenticated Workspace, RAG, Documents, Summary, Questions & Analytics Routes
app.use('/api', workspaceRouter);
app.use('/api/documents', documentsRouter);
app.use('/api/chat', chatRouter);
app.use('/api/summary', summaryRouter);
app.use('/api/questions', questionsRouter);
app.use('/api/analytics', analyticsRouter);

// Fallback for unmatched /api/* routes
app.all('/api/*', (req, res) => {
  res.status(404).json({
    error: `API route ${req.method} ${req.path} not found`,
  });
});

// Global JSON error handler
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('API Server error:', err);
  if (err instanceof ServiceConfigError) {
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
    });
  }
  res.status(err.status || err.statusCode || 500).json({
    error: err.message || 'Internal server error processing request',
  });
});

export default app;
