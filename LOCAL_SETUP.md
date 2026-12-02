# StudyAI — Local Windows Setup Guide (`http://localhost:3000`)

Follow these steps on **Windows 10 / 11** using **PowerShell** to run StudyAI locally with persistent Supabase PostgreSQL (`pgvector`), Supabase Auth, Supabase Storage, and Gemini AI.

---

## 1. Prerequisites

1. **Node.js 20 LTS or newer** (includes `npm`)
   Check in PowerShell:
   ```powershell
   node -v
   npm -v
   ```
2. **Git** (optional, if cloning from GitHub)
3. A **Supabase** project (free tier works)
4. A **Google Gemini API key** from Google AI Studio

> **Note:** Upstash QStash is **not** required for local development. When running locally via `npm run dev` or `npm start`, StudyAI runs background document ingestion directly in the persistent Node.js server and automatically recovers interrupted jobs on restart.

---

## 2. Clone & Install Dependencies

Open PowerShell in your project folder (or clone first):

```powershell
# If starting from GitHub:
# git clone https://github.com/your-org/studyai.git
# cd studyai

npm install
```

---

## 3. Configure Supabase Database, Auth & Storage

1. Open your **Supabase Dashboard** and go to **SQL Editor**.
2. Run [`supabase/migrations/001_initial_schema.sql`](./supabase/migrations/001_initial_schema.sql) in full.
   - Enables `pgcrypto` and `vector` (`pgvector`) extensions.
   - Creates all tables (`users`, `notebooks`, `documents`, `document_chunks`, `vector_embeddings`, `chat_messages`, `document_summaries`, `chat_summaries`, `processing_jobs`, `exam_results`, `recent_activity`), RLS policies, `match_document_embeddings` RPC, and the `auth.users` profile sync trigger.
   - Creates the private `studyai-documents` Storage bucket (25 MB file limit) and storage policies.
3. Run [`supabase/migrations/002_question_sets.sql`](./supabase/migrations/002_question_sets.sql) in full.
   - Creates the persistent `question_sets` table and RLS policy.
4. Confirm in **Supabase -> Storage** that the bucket `studyai-documents` exists and is set to **Private**.
5. In **Supabase -> Authentication -> URL Configuration**:
   - Set **Site URL** to `http://localhost:3000`
   - Add `http://localhost:3000` to **Redirect URLs** (for local email confirmation links).
6. Collect your Supabase keys (**Project Settings -> API** and **Project Settings -> Database**):
   - Project URL (`https://<project-ref>.supabase.co`)
   - Anon / Publishable key
   - Service Role / Secret key
   - PostgreSQL connection string (`DATABASE_URL`). Either Direct (`:5432`) or Supavisor Session/Transaction pooler (`:6543`) works locally; ensure SSL parameters match Supabase's connection string (`?sslmode=require` if required).

---

## 4. Create `.env` on Windows

Copy `.env.example` to `.env` in the repository root:

```powershell
Copy-Item .env.example .env
notepad .env
```

Fill in the required variables:

```env
GEMINI_API_KEY=your_gemini_api_key

SUPABASE_URL=https://your-project-ref.supabase.co
SUPABASE_ANON_KEY=your_supabase_anon_key
SUPABASE_SERVICE_ROLE_KEY=your_supabase_service_role_key
SUPABASE_STORAGE_BUCKET=studyai-documents

VITE_SUPABASE_URL=https://your-project-ref.supabase.co
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key

DATABASE_URL=postgresql://postgres:your_db_password@db.your-project-ref.supabase.co:5432/postgres

PORT=3000
HOST=0.0.0.0
APP_URL=http://localhost:3000
ALLOW_IN_MEMORY_FALLBACK=false
```

> **Security Reminder:** Never commit `.env` to version control, and never put `GEMINI_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, or `DATABASE_URL` in any `VITE_*` variable.

> **Optional Offline Dev Demo Fallback:** Only if you intentionally want temporary in-memory testing without connecting Supabase yet, set `ALLOW_IN_MEMORY_FALLBACK=true` in `.env` while keeping Supabase variables empty. Data stored in that mode resets when the server restarts and is automatically disabled in production.

---

## 5. Run Local Development Server

Start the full-stack app (Express API + Vite frontend middleware on port `3000`):

```powershell
npm run dev
```

Open your browser to:
- **App URL:** `http://localhost:3000`
- **Health Check:** `http://localhost:3000/api/health`

Verify `/api/health` reports:
- `"status": "ok"`
- `"databaseConnected": true`
- `"pgvectorEnabled": true`
- `"supabaseConfigured": true`
- `"geminiConfigured": true`

---

## 6. Run Production Build Locally (Optional Verification)

To build both the frontend bundle (`dist/`) and the compiled Express server (`build/server.cjs`) and run locally in production mode:

```powershell
npm run build
npm start
```

Then open `http://localhost:3000` and verify `/api/health` shows `"environment": "production"`.

---

## 7. Common Windows Troubleshooting

### Port `3000` is already in use
Find the process using port `3000` and stop it cleanly in PowerShell:

```powershell
Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue | Select-Object LocalAddress, LocalPort, State, OwningProcess
# Replace <PID> with OwningProcess from above:
Stop-Process -Id <PID> -Force
```

### `SUPABASE_NOT_CONFIGURED` or `DATABASE_NOT_CONFIGURED` on `/api/health`
- Confirm `.env` is in the project root (next to `package.json`), not saved as `.env.txt` by Notepad.
- Verify `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `DATABASE_URL` all have valid values without quotes or spaces.
- Restart `npm run dev` after editing `.env` so Vite picks up `VITE_*` values.

### `DATABASE_URL` connection timeout or SSL error
- Check your network/firewall and verify your Supabase database password in `DATABASE_URL` is URL-encoded if it contains special characters (`@`, `#`, `/`, `:`).
- Try switching to the Supabase **Supavisor Pooler** connection string (`port 6543`) from Supabase Dashboard -> **Connect**.

---

## 8. Local Verification Checklist

After starting `npm run dev` on `http://localhost:3000`:
1. Register or sign in with Supabase Auth and confirm login persists after browser refresh (`F5`).
2. Create a notebook and refresh the page to confirm PostgreSQL persistence.
3. Upload a small text PDF, a larger/scanned PDF, or DOCX/TXT/image note and confirm status advances to `COMPLETED`.
4. Ask a grounded document question in chat and verify `[DocumentName, Page X]` citations match your uploaded file, then refresh to verify chat history persists.
5. Generate a Document Summary, Chat Summary, and Practice Question Set, complete a mock exam, and check Dashboard Analytics.
