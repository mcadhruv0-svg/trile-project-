import express, { Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../middleware/authMiddleware';
import { db, isValidEntityId } from '../db/database';
import {
  GeneratedQuestionItem,
  QuestionDifficulty,
  QuestionDifficultyFilter,
  QuestionSourceReference,
  QuestionType,
} from '../db/models';
import { AIServiceError } from '../services/aiClient';
import {
  QuestionGenerationError,
  VALID_DIFFICULTIES,
  VALID_QUESTION_TYPES,
  questionService,
} from '../services/questionService';

export const questionsRouter = express.Router();
questionsRouter.use(requireAuth);

function validatePersistedQuestions(
  rawQuestions: unknown,
  defaultType: QuestionType
): { valid: true; questions: GeneratedQuestionItem[] } | { valid: false; error: string } {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return { valid: false, error: 'questions must be a non-empty array.' };
  }
  if (rawQuestions.length > 50) {
    return { valid: false, error: 'A question set cannot exceed 50 questions.' };
  }

  const sanitized: GeneratedQuestionItem[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    if (!q || typeof q !== 'object') {
      return { valid: false, error: `Question at index ${i} must be an object.` };
    }

    const qText = typeof q.question === 'string' ? q.question.trim() : '';
    if (qText.length < 5) {
      return { valid: false, error: `Question at index ${i} must have a valid question text.` };
    }

    const qType: QuestionType = VALID_QUESTION_TYPES.includes(q.type) ? q.type : defaultType;
    const rawDiff = String(q.difficulty || '').toLowerCase();
    const qDiff: QuestionDifficulty =
      rawDiff === 'easy' || rawDiff === 'hard' || rawDiff === 'medium'
        ? (rawDiff as QuestionDifficulty)
        : 'medium';

    let options: string[] | undefined;
    if (qType === 'mcq') {
      if (!Array.isArray(q.options) || q.options.length !== 4) {
        return {
          valid: false,
          error: `MCQ question at index ${i} must have exactly 4 non-empty options.`,
        };
      }
      options = q.options.map((opt: any) => String(opt ?? '').trim());
      if (options.some((opt) => !opt) || new Set(options.map((o) => o.toLowerCase())).size !== 4) {
        return {
          valid: false,
          error: `MCQ question at index ${i} must have 4 distinct non-empty options.`,
        };
      }
      if (q.correctAnswer !== undefined && q.correctAnswer !== null) {
        const idx = Number(q.correctAnswer);
        if (!Number.isInteger(idx) || idx < 0 || idx > 3) {
          return {
            valid: false,
            error: `MCQ question at index ${i} has an invalid correctAnswer index (must be 0–3).`,
          };
        }
      }
    } else if (qType === 'true_false') {
      options = ['True', 'False'];
      if (q.correctAnswer !== undefined && q.correctAnswer !== null) {
        const strVal = String(q.correctAnswer).trim().toLowerCase();
        if (strVal !== 'true' && strVal !== 'false') {
          return {
            valid: false,
            error: `True/False question at index ${i} has an invalid answer.`,
          };
        }
      }
    }

    const sourceReferences: QuestionSourceReference[] | undefined = Array.isArray(q.sourceReferences)
      ? q.sourceReferences
          .filter((ref: any) => ref && typeof ref === 'object' && typeof ref.docName === 'string')
          .map((ref: any) => ({
            documentId: typeof ref.documentId === 'string' ? ref.documentId.trim() : '',
            docName: ref.docName.trim(),
            pageStart: Math.max(1, Math.floor(Number(ref.pageStart) || 1)),
            pageEnd: Math.max(1, Math.floor(Number(ref.pageEnd || ref.pageStart) || 1)),
            section: typeof ref.section === 'string' ? ref.section.trim() : '',
            snippet: typeof ref.snippet === 'string' ? ref.snippet.trim() : '',
          }))
      : undefined;

    let normalizedCorrectAnswer = q.correctAnswer;
    if (qType === 'mcq' && normalizedCorrectAnswer !== undefined && normalizedCorrectAnswer !== null) {
      normalizedCorrectAnswer = Number(normalizedCorrectAnswer);
    } else if (
      qType === 'true_false' &&
      normalizedCorrectAnswer !== undefined &&
      normalizedCorrectAnswer !== null
    ) {
      normalizedCorrectAnswer =
        String(normalizedCorrectAnswer).trim().toLowerCase() === 'true' ? 'True' : 'False';
    } else if (typeof normalizedCorrectAnswer === 'string') {
      normalizedCorrectAnswer = normalizedCorrectAnswer.trim();
    }

    sanitized.push({
      id: isValidEntityId(q.id) ? q.id.trim() : `q_${Date.now()}_${i + 1}`,
      topic: typeof q.topic === 'string' && q.topic.trim() ? q.topic.trim() : 'General',
      type: qType,
      difficulty: qDiff,
      question: qText,
      ...(options ? { options } : {}),
      ...(normalizedCorrectAnswer !== undefined && normalizedCorrectAnswer !== null
        ? { correctAnswer: normalizedCorrectAnswer }
        : {}),
      ...(typeof q.explanation === 'string' && q.explanation.trim()
        ? { explanation: q.explanation.trim() }
        : {}),
      ...(sourceReferences && sourceReferences.length > 0 ? { sourceReferences } : {}),
    });
  }

  return { valid: true, questions: sanitized };
}

/**
 * GET /api/questions/topics/:notebookId
 * Returns topics extracted dynamically from the authenticated user's indexed documents in the notebook.
 */
questionsRouter.get('/topics/:notebookId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { notebookId } = req.params;

    if (!isValidEntityId(notebookId)) {
      return res.status(400).json({ error: 'Valid notebookId is required.' });
    }

    const rawDocIds = req.query.documentIds;
    const documentIds =
      typeof rawDocIds === 'string' && rawDocIds.trim()
        ? rawDocIds
            .split(',')
            .map((s) => s.trim())
            .filter(isValidEntityId)
        : undefined;

    const topics = await questionService.getNotebookTopics(notebookId.trim(), userId, documentIds);
    return res.json({ topics });
  } catch (err: any) {
    if (err instanceof QuestionGenerationError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    return res.status(500).json({ error: err?.message || 'Failed to load notebook topics.' });
  }
});

/**
 * POST /api/questions/generate
 * Generates PDF-grounded practice questions across 8 question types with validated citations.
 */
questionsRouter.post('/generate', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const body = req.body || {};
    const {
      notebookId,
      questionType = 'mcq',
      difficulty = 'medium',
      count = 5,
      topic = 'All Topics',
      chapterOrSection,
      documentId,
      documentIds,
      includeAnswers = true,
      includeExplanations = true,
      pageStart,
      pageEnd,
      saveSet = false,
      title,
    } = body;

    if (!isValidEntityId(notebookId)) {
      return res.status(400).json({ error: 'Valid notebookId is required to generate questions.' });
    }

    if (typeof questionType !== 'string' || !VALID_QUESTION_TYPES.includes(questionType as QuestionType)) {
      return res.status(400).json({
        error: `Invalid questionType. Supported types: ${VALID_QUESTION_TYPES.join(', ')}.`,
      });
    }

    if (
      typeof difficulty !== 'string' ||
      !VALID_DIFFICULTIES.includes(difficulty as QuestionDifficultyFilter)
    ) {
      return res.status(400).json({
        error: `Invalid difficulty. Supported values: ${VALID_DIFFICULTIES.join(', ')}.`,
      });
    }

    if (documentId !== undefined && documentId !== null && !isValidEntityId(documentId)) {
      return res.status(400).json({ error: 'Invalid documentId parameter.' });
    }

    if (documentIds !== undefined && documentIds !== null) {
      if (!Array.isArray(documentIds) || documentIds.some((id) => !isValidEntityId(id))) {
        return res.status(400).json({ error: 'documentIds must be an array of valid document IDs.' });
      }
    }

    const result = await questionService.generateQuestions({
      userId,
      notebookId: notebookId.trim(),
      questionType: questionType as QuestionType,
      difficulty: difficulty as QuestionDifficultyFilter,
      count: Number(count) || 5,
      topic: typeof topic === 'string' && topic.trim() ? topic.trim() : 'All Topics',
      chapterOrSection:
        typeof chapterOrSection === 'string' && chapterOrSection.trim()
          ? chapterOrSection.trim()
          : undefined,
      documentId: typeof documentId === 'string' ? documentId.trim() : undefined,
      documentIds: Array.isArray(documentIds)
        ? documentIds.map((id: string) => id.trim())
        : undefined,
      includeAnswers: Boolean(includeAnswers),
      includeExplanations: Boolean(includeExplanations),
      pageStart: pageStart !== undefined ? Number(pageStart) : undefined,
      pageEnd: pageEnd !== undefined ? Number(pageEnd) : undefined,
    });

    let savedSet = null;
    if (saveSet === true) {
      const cleanTopic =
        typeof chapterOrSection === 'string' && chapterOrSection.trim()
          ? chapterOrSection.trim()
          : typeof topic === 'string' && topic.trim()
          ? topic.trim()
          : 'All Topics';
      const setTitle =
        typeof title === 'string' && title.trim()
          ? title.trim()
          : `${cleanTopic} (${questionType.replace('_', ' ').toUpperCase()})`;

      savedSet = await db.createQuestionSet({
        userId,
        notebookId: notebookId.trim(),
        title: setTitle,
        sourceDocumentIds: result.sourceDocuments.map((d) => d.id),
        sourceDocumentNames: result.sourceDocuments.map((d) => d.originalFileName),
        topic: cleanTopic,
        questionType: questionType as QuestionType,
        difficulty: difficulty as QuestionDifficultyFilter,
        includeAnswers: Boolean(includeAnswers),
        questionCount: result.questions.length,
        questions: result.questions,
      });

      const nbRecord = await db.getNotebook(notebookId.trim(), userId);
      await db.addActivity({
        id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        userId,
        type: 'note',
        title: `Saved question set: ${savedSet.title}`,
        subtitle: `${savedSet.questionCount} ${savedSet.questionType.replace('_', ' ')} question(s) • ${savedSet.topic}`,
        timestamp: 'Just now',
        notebookTitle: nbRecord?.title || 'Notebook',
      });
    }

    return res.json({
      success: true,
      notebookId: notebookId.trim(),
      ...result,
      ...(savedSet ? { savedSet } : {}),
    });
  } catch (err: any) {
    console.error('Question generation error:', err);
    if (err instanceof QuestionGenerationError) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
        retryable: false,
      });
    }
    if (err instanceof AIServiceError) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
        retryable: err.retryable,
      });
    }
    return res.status(500).json({
      error: err?.message || 'Failed to generate practice questions.',
      retryable: true,
    });
  }
});

/**
 * GET /api/questions/sets/:notebookId
 * Lists all saved question sets belonging to the authenticated user inside the specified notebook.
 */
questionsRouter.get('/sets/:notebookId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { notebookId } = req.params;
    if (!isValidEntityId(notebookId)) {
      return res.status(400).json({ error: 'Valid notebookId is required.' });
    }

    const nb = await db.getNotebook(notebookId.trim(), userId);
    if (!nb) {
      return res.status(404).json({ error: 'Notebook not found for your account.' });
    }

    const questionSets = await db.getQuestionSetsByNotebook(notebookId.trim(), userId);
    return res.json({ questionSets });
  } catch (err: any) {
    console.error('List question sets error:', err);
    return res.status(500).json({ error: err?.message || 'Failed to list question sets.' });
  }
});

/**
 * GET /api/questions/set/:setId
 * Retrieves a single saved question set owned by the authenticated user.
 */
questionsRouter.get('/set/:setId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { setId } = req.params;
    if (!isValidEntityId(setId)) {
      return res.status(400).json({ error: 'Valid setId is required.' });
    }

    const questionSet = await db.getQuestionSetById(setId.trim(), userId);
    if (!questionSet) {
      return res.status(404).json({ error: 'Question set not found.' });
    }

    return res.json({ questionSet });
  } catch (err: any) {
    console.error('Get question set error:', err);
    return res.status(500).json({ error: err?.message || 'Failed to load question set.' });
  }
});

/**
 * POST /api/questions/sets
 * Saves a generated or customized question set for the authenticated user.
 */
questionsRouter.post('/sets', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const body = req.body || {};
    const {
      notebookId,
      title,
      sourceDocumentIds = [],
      sourceDocumentNames = [],
      topic = 'All Topics',
      questionType = 'mcq',
      difficulty = 'medium',
      includeAnswers = true,
      questions,
    } = body;

    if (!isValidEntityId(notebookId)) {
      return res.status(400).json({ error: 'Valid notebookId is required.' });
    }

    if (typeof title !== 'string' || !title.trim() || title.trim().length > 200) {
      return res.status(400).json({ error: 'Title is required (1–200 characters).' });
    }

    if (typeof questionType !== 'string' || !VALID_QUESTION_TYPES.includes(questionType as QuestionType)) {
      return res.status(400).json({
        error: `Invalid questionType. Supported types: ${VALID_QUESTION_TYPES.join(', ')}.`,
      });
    }

    if (
      typeof difficulty !== 'string' ||
      !VALID_DIFFICULTIES.includes(difficulty as QuestionDifficultyFilter)
    ) {
      return res.status(400).json({
        error: `Invalid difficulty. Supported values: ${VALID_DIFFICULTIES.join(', ')}.`,
      });
    }

    if (sourceDocumentIds !== undefined && !Array.isArray(sourceDocumentIds)) {
      return res.status(400).json({ error: 'sourceDocumentIds must be an array.' });
    }

    if (
      Array.isArray(sourceDocumentIds) &&
      sourceDocumentIds.some((id: any) => !isValidEntityId(id))
    ) {
      return res.status(400).json({ error: 'Invalid document ID in sourceDocumentIds.' });
    }

    const validated = validatePersistedQuestions(questions, questionType as QuestionType);
    if (validated.valid === false) {
      return res.status(400).json({ error: validated.error });
    }

    const nb = await db.getNotebook(notebookId.trim(), userId);
    if (!nb) {
      return res.status(404).json({ error: 'Notebook not found for your account.' });
    }

    const saved = await db.createQuestionSet({
      userId,
      notebookId: nb.id,
      title: title.trim(),
      sourceDocumentIds: Array.isArray(sourceDocumentIds)
        ? sourceDocumentIds.map((id: string) => id.trim())
        : [],
      sourceDocumentNames: Array.isArray(sourceDocumentNames)
        ? sourceDocumentNames.map((n: any) => String(n || '').trim()).filter(Boolean)
        : [],
      topic: typeof topic === 'string' && topic.trim() ? topic.trim() : 'All Topics',
      questionType: questionType as QuestionType,
      difficulty: difficulty as QuestionDifficultyFilter,
      includeAnswers: Boolean(includeAnswers),
      questionCount: validated.questions.length,
      questions: validated.questions,
    });

    await db.addActivity({
      id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      userId,
      type: 'note',
      title: `Saved question set: ${saved.title}`,
      subtitle: `${saved.questionCount} ${saved.questionType.replace('_', ' ')} question(s) • ${saved.topic}`,
      timestamp: 'Just now',
      notebookTitle: nb.title,
    });

    return res.status(201).json({ success: true, questionSet: saved });
  } catch (err: any) {
    console.error('Save question set error:', err);
    if (
      typeof err?.message === 'string' &&
      (err.message.includes('not belong') || err.message.includes('not found'))
    ) {
      return res.status(404).json({ error: err.message });
    }
    return res.status(500).json({ error: err?.message || 'Failed to save question set.' });
  }
});

/**
 * PATCH /api/questions/sets/:setId
 * Updates a saved question set's title, topic, includeAnswers flag, or questions array.
 */
questionsRouter.patch('/sets/:setId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { setId } = req.params;
    if (!isValidEntityId(setId)) {
      return res.status(400).json({ error: 'Valid setId is required.' });
    }

    const existing = await db.getQuestionSetById(setId.trim(), userId);
    if (!existing) {
      return res.status(404).json({ error: 'Question set not found.' });
    }

    const body = req.body || {};
    const updates: {
      title?: string;
      topic?: string;
      includeAnswers?: boolean;
      questions?: GeneratedQuestionItem[];
    } = {};

    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 200) {
        return res.status(400).json({ error: 'Title must be a non-empty string (1–200 characters).' });
      }
      updates.title = body.title.trim();
    }

    if (body.topic !== undefined) {
      if (typeof body.topic !== 'string' || !body.topic.trim()) {
        return res.status(400).json({ error: 'Topic must be a non-empty string.' });
      }
      updates.topic = body.topic.trim();
    }

    if (body.includeAnswers !== undefined) {
      if (typeof body.includeAnswers !== 'boolean') {
        return res.status(400).json({ error: 'includeAnswers must be a boolean.' });
      }
      updates.includeAnswers = body.includeAnswers;
    }

    if (body.questions !== undefined) {
      const validated = validatePersistedQuestions(body.questions, existing.questionType);
      if (validated.valid === false) {
        return res.status(400).json({ error: validated.error });
      }
      updates.questions = validated.questions;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid update fields provided.' });
    }

    const updated = await db.updateQuestionSet(setId.trim(), userId, updates);
    if (!updated) {
      return res.status(404).json({ error: 'Question set not found.' });
    }

    return res.json({ success: true, questionSet: updated });
  } catch (err: any) {
    console.error('Update question set error:', err);
    return res.status(500).json({ error: err?.message || 'Failed to update question set.' });
  }
});

/**
 * DELETE /api/questions/sets/:setId
 * Deletes a saved question set owned by the authenticated user. Does not touch documents or exam results.
 */
questionsRouter.delete('/sets/:setId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { setId } = req.params;
    if (!isValidEntityId(setId)) {
      return res.status(400).json({ error: 'Valid setId is required.' });
    }

    const deleted = await db.deleteQuestionSet(setId.trim(), userId);
    if (!deleted) {
      return res.status(404).json({ error: 'Question set not found.' });
    }

    return res.json({ success: true, deletedId: setId.trim() });
  } catch (err: any) {
    console.error('Delete question set error:', err);
    return res.status(500).json({ error: err?.message || 'Failed to delete question set.' });
  }
});
