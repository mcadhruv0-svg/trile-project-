import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { app } from './server/app';
import { config } from './server/config';
import { jobQueueService } from './server/queue/jobQueueService';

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
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, config.HOST, () => {
    console.log(`AI Student RAG Server running on http://${config.HOST}:${PORT}`);
    jobQueueService.recoverInterruptedLocalJobs().catch((err) => {
      console.warn('[Startup] Could not run local ingestion job recovery:', err?.message || err);
    });
  });
}

startServer();
