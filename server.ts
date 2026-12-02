import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { app } from './server/app';
import { config } from './server/config';
import {
  getMissingServerEnvVars,
  isLocalInMemoryMode,
  isSupabaseBackendConfigured,
} from './server/db/supabaseClient';
import { isQStashDispatchEnabled, jobQueueService } from './server/queue/jobQueueService';
import { isGeminiConfigured } from './server/services/aiClient';

async function startServer() {
  const PORT = config.PORT;

  // Vite middleware setup for local development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, config.HOST, () => {
    const supabaseOk = isSupabaseBackendConfigured();
    const localMode = isLocalInMemoryMode();
    const missing = getMissingServerEnvVars();

    console.log(`StudyAI server running at http://localhost:${PORT} (bound to ${config.HOST}:${PORT})`);
    console.log(
      `[Environment] Mode=${config.IS_PRODUCTION ? 'production' : 'development'} | DB=${
        supabaseOk
          ? 'Supabase PostgreSQL'
          : localMode
          ? 'Local In-Memory Fallback (ALLOW_IN_MEMORY_FALLBACK=true)'
          : `NOT CONFIGURED (missing: ${missing.join(', ')})`
      } | Gemini=${isGeminiConfigured() ? 'configured' : 'MISSING GEMINI_API_KEY'} | QStash=${
        isQStashDispatchEnabled() ? 'enabled' : 'local-node-queue'
      }`
    );

    if (!supabaseOk && !localMode) {
      console.warn(
        `[Startup Warning] Supabase backend credentials are missing (${missing.join(', ')}). Add them to .env (see LOCAL_SETUP.md) or set ALLOW_IN_MEMORY_FALLBACK=true for temporary non-persistent local testing.`
      );
    }

    if (supabaseOk || localMode) {
      jobQueueService.recoverInterruptedLocalJobs().catch((err) => {
        console.warn('[Startup] Could not run local ingestion job recovery:', err?.message || err);
      });
    }
  });
}

startServer();
