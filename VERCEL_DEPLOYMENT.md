# StudyAI — Vercel Production Deployment Guide

This guide covers deploying the unified StudyAI codebase to **Vercel** using:
- Static Vite frontend (`dist/`) + Express serverless API (`/api/index.ts`)
- **Supabase PostgreSQL + `pgvector`** via Supavisor transaction pooling (`:6543`)
- **Direct browser-to-Supabase Storage signed uploads** (supports files up to 25 MB without hitting Vercel's 4.5 MB serverless body limit)
- **Upstash QStash** webhook-driven background processing and resumable OCR batching (within Vercel's 60s function limit)

---

## 1. Architecture on Vercel

1. **Client Uploads (> 4.5 MB safe)**:
   - Browser hashes the file (SHA-256) locally, requests a signed upload URL via `POST /api/documents/upload-url`, uploads directly to private Supabase Storage (`uploadToSignedUrl`), and registers/enqueues ingestion via `POST /api/documents/register`.
2. **Background Ingestion & Resumable OCR**:
   - `POST /api/documents/register` publishes a signed QStash webhook to `POST /api/jobs/process-document`.
   - Each serverless invocation processes bounded OCR page batches (`VERCEL_MAX_OCR_BATCHES_PER_RUN`, default 2 batches × 3 pages = 6 scanned pages per invocation), persists completed page transcriptions to an OCR checkpoint in Supabase Storage, and automatically publishes a QStash continuation job until the full book is complete.
3. **Routing (`vercel.json`)**:
   - `/api/(.*)` routes to `/api/index.ts` (`maxDuration: 60`, `memory: 1024`).
   - All other routes (`/((?!api/).*)`) rewrite to `/index.html` for client-side SPA navigation.

---

## 2. Supabase Production Preparation

1. Ensure both SQL migrations have been run in **Supabase -> SQL Editor**:
   - `supabase/migrations/001_initial_schema.sql`
   - `supabase/migrations/002_question_sets.sql`
2. **Use the Supavisor Transaction Pooler URL (`:6543`)** for `DATABASE_URL` on Vercel:
   - In Supabase Dashboard -> **Connect -> Transaction pooler** (port `6543`).
   - Example format:
     ```text
     postgresql://postgres.<project-ref>:<url-encoded-password>@aws-0-<region>.pooler.supabase.com:6543/postgres?pgbouncer=true
     ```
   - Using port `:5432` directly from serverless functions can exhaust PostgreSQL connection slots under concurrent traffic.
3. In **Supabase -> Authentication -> URL Configuration**:
   - Update **Site URL** to your production URL, e.g. `https://your-studyai-app.vercel.app`
   - Add both `https://your-studyai-app.vercel.app` and `https://*.vercel.app` (if using Preview deployments) to **Redirect URLs**.

---

## 3. Set Up Upstash QStash (Free Tier Supported)

1. Create a free account at [Upstash Console](https://console.upstash.com/) and open **QStash**.
2. Copy these three values from the QStash dashboard:
   - `QSTASH_TOKEN`
   - `QSTASH_CURRENT_SIGNING_KEY`
   - `QSTASH_NEXT_SIGNING_KEY`
3. Make sure **Vercel Deployment Protection** (or Password/SSO Protection) does **not** block external QStash webhook `POST` requests to `/api/jobs/process-document`:
   - In Vercel Project Settings -> **Deployment Protection**, either disable protection on Production or configure a Protection Bypass for Automation if required. (`/api/jobs/process-document` is protected cryptographically by QStash's `Upstash-Signature` verification.)

---

## 4. Required Vercel Environment Variables

In **Vercel -> Project -> Settings -> Environment Variables**, configure these for **Production** (and Preview if testing preview URLs):

| Variable | Scope | Notes |
| --- | --- | --- |
| `GEMINI_API_KEY` | Server | Your Google Gemini API key |
| `SUPABASE_URL` | Server | `https://<project-ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | Server | Supabase anon/publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | Server | Supabase service role/secret key (server-only) |
| `SUPABASE_STORAGE_BUCKET` | Server | `studyai-documents` |
| `VITE_SUPABASE_URL` | Client + Build | `https://<project-ref>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | Client + Build | Supabase anon/publishable key |
| `DATABASE_URL` | Server | **Supavisor pooler `:6543`** connection string |
| `APP_URL` | Server | Exact HTTPS URL of your Vercel deployment (e.g. `https://your-app.vercel.app`) |
| `QSTASH_TOKEN` | Server | Upstash QStash token |
| `QSTASH_CURRENT_SIGNING_KEY` | Server | Upstash QStash current signing key |
| `QSTASH_NEXT_SIGNING_KEY` | Server | Upstash QStash next signing key |

Optional:
- `CORS_ORIGIN`: Only needed if an external frontend domain calls this API.
- `VERCEL_MAX_OCR_BATCHES_PER_RUN`: Defaults to `2` (safe for 60s Vercel Hobby/Pro function limit).
- `GEMINI_TEXT_MODELS` / `GEMINI_OCR_MODELS`: Comma-separated model priority overrides.

---

## 5. Deploy from Windows PowerShell

### Option A: Git-Connected Vercel Deployment (Recommended)
1. Push your repository to GitHub (`git add`, `git commit`, `git push`).
2. Import the repository in the Vercel Dashboard.
   - Framework Preset: **Vite**
   - Build Command: `npm run build`
   - Output Directory: `dist`
3. Add all Environment Variables listed above.
4. Click **Deploy**.

### Option B: Vercel CLI from Windows PowerShell

```powershell
# Install Vercel CLI once
npm install -g vercel

# Authenticate
vercel login

# Link project (select existing or create new)
vercel link

# Run a production build check locally first
npm run build

# Deploy to production
vercel --prod
```

---

## 6. Post-Deployment Verification Checklist

1. Open `https://your-app.vercel.app/api/health` and confirm:
   - `"environment": "vercel"`
   - `"databaseConnected": true`
   - `"pgvectorEnabled": true`
   - `"supabaseConfigured": true`
   - `"geminiConfigured": true`
   - `"qstashConfigured": true`
2. Open `https://your-app.vercel.app` and verify client-side routes refresh cleanly without 404 errors.
3. Sign in with Supabase Auth and confirm session persistence.
4. Upload a **> 5 MB PDF** and verify:
   - Browser uploads directly to Supabase Storage (does not send binary through `/api/documents/upload`).
   - Status progresses through `QUEUED -> EXTRACTING / OCR -> CHUNKING -> EMBEDDING -> COMPLETED`.
5. Ask questions in AI Tutor chat and verify citations, chat persistence across reload, summaries, and question generation.

---

## 7. Known Serverless Constraints & Limits

- **Max Upload Size**: `25 MB` per file (enforced in both app config and Supabase Storage bucket policy).
- **Large Multi-Page Scanned Books**: Large scanned PDFs process in resumable checkpoints via QStash continuations (~6 scanned pages per invocation) so they respect Vercel's 60-second execution limit; very large scanned books will take multiple sequential QStash hops and require QStash to be active.
- **No Ephemeral Disk Persistence**: All user files, OCR checkpoints, chunks, embeddings, and chat history live in Supabase Storage and PostgreSQL.
