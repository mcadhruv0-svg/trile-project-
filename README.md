# StudyAI — AI Student Learning & Exam Preparation Assistant

A full-stack Retrieval-Augmented Generation (RAG) study assistant combining **NotebookLM-style grounded document Q&A with page citations** and **ChatGPT-style natural conversational tutoring**, built with React, Express, PostgreSQL (`pgvector`), Supabase Auth/Storage, and Google Gemini.

One unified codebase supports both:
- **Local Windows Development**: Persistent Node + Express + Vite server on `http://localhost:3000` with Supabase persistence and local background job execution.
- **Vercel Production**: Static Vite SPA + Express serverless API (`/api/index.ts`), direct browser-to-Supabase signed uploads, and Upstash QStash resumable OCR batching.

---

## Key Features

1. **Multi-Format Document Ingestion & RAG Pipeline**
   - Supports **PDF (`.pdf`)**, **Word Documents (`.doc`, `.docx`)**, **Images & Handwritten Notes (`.png`, `.jpg`, `.jpeg`, `.webp`)**, and **Text/Markdown (`.txt`, `.md`)** up to 25 MB.
   - Page-by-page text extraction (`pdf-parse`, `mammoth`, `word-extractor`), boilerplate cleaning, structural heading detection, and semantic chunking with page tracking.
   - Multimodal Gemini Vision OCR for scanned PDFs, handwritten lecture notes, and embedded figures, with page-level checkpoints.
   - Hybrid retrieval combining 128-dimensional `pgvector` cosine similarity and PostgreSQL lexical scoring.

2. **Interactive Study Notebooks & Grounded AI Tutor**
   - Organize materials into course notebooks (e.g., *MCA-201 DBMS*, *Operating Systems*, *Computer Networks*).
   - Three grounded answering modes: Document-only, Combined (sources + general knowledge clearly separated), and General Tutor, with persistent multi-turn chat history and validated `[Document, Page X]` citations.

3. **Smart Summaries, Question Generator & Timed Exam Mode**
   - Generate and cache document summaries and conversation summaries.
   - Generate grounded practice question sets (`mcq`, `true_false`, `fill_blank`, `short`, `long`, `conceptual`, `scenario`, `viva`) and take timed exams with topic weakness analytics.

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 6, Tailwind CSS v4, Lucide Icons, Recharts, Canvas Confetti
- **Backend**: Node.js, Express, Multer, Upstash QStash (`@upstash/qstash`)
- **Database, Auth & Storage**: Supabase Auth, PostgreSQL + `pgvector`, Supabase Private Storage
- **AI**: Google GenAI SDK (`@google/genai`) server-side integration
- **Document Parsing**: `pdf-parse` v2, `mammoth`, `word-extractor`

---

## Quick Start

- **Local Setup on Windows**: Follow [LOCAL_SETUP.md](./LOCAL_SETUP.md) for step-by-step PowerShell setup, Supabase migrations, `.env` configuration, and running `npm run dev` on `http://localhost:3000`.
- **Deploying to Vercel**: Follow [VERCEL_DEPLOYMENT.md](./VERCEL_DEPLOYMENT.md) for Supavisor pooling, direct signed uploads, Upstash QStash webhook configuration, and production verification.

---

## Project Directory Structure

```text
├── api/
│   └── index.ts                  # Vercel serverless Express entry point
├── server/
│   ├── api/                      # Express REST route handlers (chat, documents, jobs, questions, summary, analytics, workspace)
│   ├── db/
│   │   ├── database.ts           # PostgreSQL persistence layer + fallback adapter
│   │   ├── inMemoryDatabase.ts   # Explicit opt-in dev-only fallback store
│   │   ├── models.ts             # Backend data models
│   │   └── supabaseClient.ts     # Supabase Auth/Admin + pg Pool configuration
│   ├── middleware/               # Auth & rate-limiting middleware
│   ├── queue/
│   │   ├── documentProcessor.ts  # Idempotent ingestion + resumable OCR checkpoint pipeline
│   │   └── jobQueueService.ts    # QStash + local Node job dispatch & startup recovery
│   ├── services/                 # Gemini AI client, OCR, PDF/DOCX extractor, chunker, embeddings, retriever, vectorStore
│   ├── app.ts                    # Express app, security headers, CORS, routes, static/SPA serving
│   └── config.ts                 # Centralized runtime configuration
├── src/
│   ├── components/               # React UI components (Workspace, Dashboard, Modals, Auth, Analytics, Settings)
│   ├── lib/supabase.ts           # Browser Supabase client
│   ├── services/apiService.ts    # Typed frontend API + direct signed upload client
│   └── App.tsx                   # Application controller & state manager
├── supabase/migrations/          # SQL schemas (001_initial_schema.sql, 002_question_sets.sql)
├── server.ts                     # Persistent local/self-hosted Node + Express + Vite server
├── vercel.json                   # Vercel function settings & API/SPA rewrites
├── LOCAL_SETUP.md                # Windows local setup guide
└── VERCEL_DEPLOYMENT.md          # Vercel production deployment guide
```
