-- ============================================================================
-- StudyAI Phase 4, Stage 2: Persistent AI Question Sets Table
-- Additive migration - preserves all existing tables and records.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.question_sets (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  notebook_id TEXT NOT NULL REFERENCES public.notebooks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source_document_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_document_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  topic TEXT NOT NULL DEFAULT 'All Topics',
  question_type TEXT NOT NULL CHECK (
    question_type IN (
      'mcq',
      'true_false',
      'fill_blank',
      'short',
      'long',
      'conceptual',
      'scenario',
      'viva'
    )
  ),
  difficulty TEXT NOT NULL CHECK (
    difficulty IN ('easy', 'medium', 'hard', 'mixed')
  ),
  include_answers BOOLEAN NOT NULL DEFAULT TRUE,
  question_count INTEGER NOT NULL DEFAULT 0 CHECK (question_count >= 0),
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_question_sets_user_id
  ON public.question_sets(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_question_sets_notebook_id
  ON public.question_sets(notebook_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_question_sets_user_notebook_created
  ON public.question_sets(user_id, notebook_id, created_at DESC);

ALTER TABLE public.question_sets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS question_sets_owner_isolation ON public.question_sets;
CREATE POLICY question_sets_owner_isolation ON public.question_sets
  FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
