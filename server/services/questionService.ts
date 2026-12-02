import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { db, isValidEntityId } from '../db/database';
import {
  DocumentChunk,
  DocumentRecord,
  GeneratedQuestionItem,
  QuestionDifficulty,
  QuestionDifficultyFilter,
  QuestionSourceReference,
  QuestionType,
  RetrievalResult,
} from '../db/models';
import { contextBuilder, ConstructedContext } from './contextBuilder';
import { tokenizeAcademicText } from './embeddingService';
import { retriever } from './retriever';
import {
  AIServiceError,
  classifyGeminiError,
  getGeminiClientOrThrow,
  getGeminiTextModels,
  getRetryDelayMs,
} from './aiClient';

export type GeneratedQuestionType = QuestionType;
export type GeneratedQuestionDifficulty = QuestionDifficultyFilter;
export type GeneratedPracticeQuestion = GeneratedQuestionItem;

export const VALID_QUESTION_TYPES: readonly QuestionType[] = [
  'mcq',
  'true_false',
  'fill_blank',
  'short',
  'long',
  'conceptual',
  'scenario',
  'viva',
];

export const VALID_DIFFICULTIES: readonly QuestionDifficultyFilter[] = [
  'easy',
  'medium',
  'hard',
  'mixed',
];

export class QuestionGenerationError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(
    message: string,
    statusCode: number = 400,
    code: string = 'QUESTION_GENERATION_ERROR'
  ) {
    super(message);
    this.name = 'QuestionGenerationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface GenerateQuestionsOptions {
  userId: string;
  notebookId: string;
  questionType?: QuestionType;
  difficulty?: QuestionDifficultyFilter;
  count?: number;
  topic?: string;
  chapterOrSection?: string;
  documentId?: string;
  documentIds?: string[];
  includeAnswers?: boolean;
  includeExplanations?: boolean;
  pageStart?: number;
  pageEnd?: number;
  clientOverride?: {
    models: {
      generateContent: (params: any) => Promise<any>;
    };
  };
  retryBaseDelayMs?: number;
}

export interface GenerateQuestionsResult {
  questions: GeneratedQuestionItem[];
  topics: string[];
  groundedDocumentCount: number;
  sourceDocuments: Array<{ id: string; originalFileName: string; totalPages: number }>;
  requestedCount: number;
  generatedCount: number;
  shortfallNotice?: string;
}

function normalizeDocName(name: string): string {
  return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeDocStem(name: string): string {
  return normalizeDocName(name)
    .replace(/\.(?:pdf|docx?|txt|md|png|jpe?g|webp)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pageOverlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  const minA = Math.min(aStart, aEnd);
  const maxA = Math.max(aStart, aEnd);
  const minB = Math.min(bStart, bEnd);
  const maxB = Math.max(bStart, bEnd);
  return minA <= maxB && minB <= maxA;
}

export function normalizeQuestionStem(text: string): string {
  return (text || '')
    .toLowerCase()
    .replace(/_{2,}/g, ' blank ')
    .replace(/\[blank\]/gi, ' blank ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNearDuplicateQuestion(
  candidateQuestion: string,
  acceptedNormalizedStems: Array<{ norm: string; tokens: Set<string> }>
): boolean {
  const norm = normalizeQuestionStem(candidateQuestion);
  if (!norm) return true;

  const candidateTokens = new Set(tokenizeAcademicText(norm));

  for (const prev of acceptedNormalizedStems) {
    if (prev.norm === norm) {
      return true;
    }

    if (candidateTokens.size >= 4 && prev.tokens.size >= 4) {
      let intersection = 0;
      for (const tok of candidateTokens) {
        if (prev.tokens.has(tok)) {
          intersection++;
        }
      }
      const unionSize = candidateTokens.size + prev.tokens.size - intersection;
      const jaccard = unionSize > 0 ? intersection / unionSize : 0;
      if (jaccard >= 0.78) {
        return true;
      }
    }
  }

  return false;
}

function sanitizeInlineCitationsInText(
  text: string,
  sourcesList: ConstructedContext['sourcesList']
): string {
  if (!text) return '';
  return text
    .replace(
      /\[([^\]\n,;]+?),\s*(?:Pages?\s*|pp?\.\s*)?(\d+)(?:\s*[-–]\s*(\d+))?\]/gi,
      (fullMatch, rawDoc, rawP1, rawP2) => {
        const docKey = normalizeDocName(rawDoc);
        const docStem = normalizeDocStem(rawDoc);
        const p1 = parseInt(rawP1, 10);
        const p2 = rawP2 ? parseInt(rawP2, 10) : p1;
        const matched = sourcesList.find((s) => {
          const sameDoc =
            normalizeDocName(s.docName) === docKey || normalizeDocStem(s.docName) === docStem;
          return sameDoc && pageOverlaps(p1, p2, s.pageStart, s.pageEnd);
        });
        return matched ? fullMatch : '';
      }
    )
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,;:])/g, '$1')
    .trim();
}

function hasSourceGroundingOverlap(
  questionText: string,
  answerText: string,
  explanationText: string,
  chunk: DocumentChunk
): boolean {
  const combinedText = `${questionText} ${answerText} ${explanationText}`.trim();
  const qaTokens = new Set(tokenizeAcademicText(combinedText));
  if (qaTokens.size === 0) return false;

  const sourceCorpus = `${chunk.heading || ''} ${chunk.section || ''} ${chunk.text || ''}`;
  const sourceTokens = new Set(tokenizeAcademicText(sourceCorpus));

  let overlapCount = 0;
  let strongTokenMatch = false;

  for (const tok of qaTokens) {
    if (sourceTokens.has(tok)) {
      overlapCount++;
      if (tok.length >= 5) {
        strongTokenMatch = true;
      }
    } else if (tok.length >= 6) {
      for (const sTok of sourceTokens) {
        if (sTok.length >= 6 && (sTok.startsWith(tok.slice(0, 6)) || tok.startsWith(sTok.slice(0, 6)))) {
          overlapCount++;
          strongTokenMatch = true;
          break;
        }
      }
    }
  }

  return overlapCount >= 2 || (overlapCount >= 1 && strongTokenMatch);
}

function resolveValidatedSourceReferences(
  rawItem: any,
  questionText: string,
  answerText: string,
  explanationText: string,
  sourcesList: ConstructedContext['sourcesList'],
  chunks: DocumentChunk[]
): QuestionSourceReference[] {
  if (!sourcesList.length || !chunks.length) {
    return [];
  }

  const candidateIndices = new Set<number>();

  if (Array.isArray(rawItem?.sourceNumbers)) {
    for (const rawNum of rawItem.sourceNumbers) {
      const idxNum = Number(rawNum);
      if (Number.isInteger(idxNum) && idxNum >= 1 && idxNum <= sourcesList.length) {
        candidateIndices.add(idxNum - 1);
      }
    }
  }

  if (Array.isArray(rawItem?.citedSources)) {
    for (const cited of rawItem.citedSources) {
      if (!cited || typeof cited !== 'object') continue;
      if (
        typeof cited.sourceNumber === 'number' &&
        Number.isInteger(cited.sourceNumber) &&
        cited.sourceNumber >= 1 &&
        cited.sourceNumber <= sourcesList.length
      ) {
        const target = sourcesList[cited.sourceNumber - 1];
        const docOk =
          !cited.documentName ||
          normalizeDocName(cited.documentName) === normalizeDocName(target.docName) ||
          normalizeDocStem(cited.documentName) === normalizeDocStem(target.docName);
        const p1 = typeof cited.pageStart === 'number' ? cited.pageStart : target.pageStart;
        const p2 = typeof cited.pageEnd === 'number' ? cited.pageEnd : p1;
        if (docOk && pageOverlaps(p1, p2, target.pageStart, target.pageEnd)) {
          candidateIndices.add(cited.sourceNumber - 1);
        }
      } else if (typeof cited.documentName === 'string' && typeof cited.pageStart === 'number') {
        const docKey = normalizeDocName(cited.documentName);
        const docStem = normalizeDocStem(cited.documentName);
        const p1 = Number(cited.pageStart);
        const p2 = Number(cited.pageEnd || p1);
        const matchedIdx = sourcesList.findIndex((s) => {
          const sameDoc =
            normalizeDocName(s.docName) === docKey || normalizeDocStem(s.docName) === docStem;
          return sameDoc && pageOverlaps(p1, p2, s.pageStart, s.pageEnd);
        });
        if (matchedIdx >= 0) {
          candidateIndices.add(matchedIdx);
        }
      }
    }
  }

  const verifiedRefs: QuestionSourceReference[] = [];
  const seenKeys = new Set<string>();

  for (const idx of candidateIndices) {
    const src = sourcesList[idx];
    const chunk = chunks[idx];
    if (!src || !chunk) continue;

    if (!hasSourceGroundingOverlap(questionText, answerText, explanationText, chunk)) {
      continue;
    }

    const key = `${src.documentId}:${src.pageStart}:${src.pageEnd}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      verifiedRefs.push({
        documentId: src.documentId,
        docName: src.docName,
        pageStart: src.pageStart,
        pageEnd: src.pageEnd,
        section: src.section || src.heading || '',
        snippet: src.snippet,
      });
    }
  }

  return verifiedRefs;
}

export function validateGeneratedQuestions(params: {
  rawItems: any[];
  questionType: QuestionType;
  requestedDifficulty: QuestionDifficultyFilter;
  defaultTopic: string;
  includeAnswers: boolean;
  includeExplanations: boolean;
  sourcesList: ConstructedContext['sourcesList'];
  chunks: DocumentChunk[];
  existingStems?: Array<{ norm: string; tokens: Set<string> }>;
  maxCount: number;
}): {
  accepted: GeneratedQuestionItem[];
  rejectedReasons: string[];
  acceptedStems: Array<{ norm: string; tokens: Set<string> }>;
} {
  const {
    rawItems,
    questionType,
    requestedDifficulty,
    defaultTopic,
    includeAnswers,
    includeExplanations,
    sourcesList,
    chunks,
    existingStems = [],
    maxCount,
  } = params;

  const accepted: GeneratedQuestionItem[] = [];
  const rejectedReasons: string[] = [];
  const seenStems = [...existingStems];
  const ts = Date.now();
  const difficultyCycle: QuestionDifficulty[] = ['easy', 'medium', 'hard'];

  for (let i = 0; i < rawItems.length && accepted.length < maxCount; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') {
      rejectedReasons.push(`item_${i}: non-object payload`);
      continue;
    }

    let qText = typeof item.question === 'string' ? item.question.trim() : '';
    if (questionType === 'fill_blank') {
      qText = qText.replace(/\[blank\]|\(\s*blank\s*\)/gi, '______').trim();
    }

    const minQLength = questionType === 'fill_blank' ? 10 : 12;
    if (!qText || qText.length < minQLength) {
      rejectedReasons.push(`item_${i}: question text empty or too short`);
      continue;
    }

    if (isNearDuplicateQuestion(qText, seenStems)) {
      rejectedReasons.push(`item_${i}: duplicate or near-duplicate question`);
      continue;
    }

    const cleanTopic =
      typeof item.topic === 'string' && item.topic.trim() ? item.topic.trim() : defaultTopic;

    const rawDifficulty = String(item.difficulty || '').trim().toLowerCase();
    const itemDifficulty: QuestionDifficulty =
      requestedDifficulty === 'mixed'
        ? rawDifficulty === 'easy' || rawDifficulty === 'medium' || rawDifficulty === 'hard'
          ? (rawDifficulty as QuestionDifficulty)
          : difficultyCycle[accepted.length % difficultyCycle.length]
        : requestedDifficulty;

    const rawExplanation =
      typeof item.explanation === 'string'
        ? sanitizeInlineCitationsInText(item.explanation, sourcesList)
        : '';

    if (includeExplanations && rawExplanation.length < 10) {
      rejectedReasons.push(`item_${i}: missing or trivial explanation`);
      continue;
    }

    let options: string[] | undefined;
    let validatedAnswerForGrounding = '';
    let finalCorrectAnswer: number | string | undefined;

    if (questionType === 'mcq') {
      if (!Array.isArray(item.options) || item.options.length !== 4) {
        rejectedReasons.push(`item_${i}: MCQ must contain exactly 4 options`);
        continue;
      }

      const cleanedOptions = item.options.map((o: any) => String(o ?? '').trim());
      if (cleanedOptions.some((o: string) => o.length === 0)) {
        rejectedReasons.push(`item_${i}: MCQ contains empty option`);
        continue;
      }

      const distinctCheck = new Set(cleanedOptions.map((o: string) => o.toLowerCase()));
      if (distinctCheck.size !== 4) {
        rejectedReasons.push(`item_${i}: MCQ options must all be distinct`);
        continue;
      }

      const rawIdx = item.correctIndex;
      const parsedIdx =
        typeof rawIdx === 'number'
          ? rawIdx
          : typeof rawIdx === 'string' && /^-?\d+$/.test(rawIdx.trim())
          ? Number(rawIdx.trim())
          : NaN;

      if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx > 3) {
        rejectedReasons.push(`item_${i}: invalid MCQ correctIndex (${String(rawIdx)})`);
        continue;
      }

      options = cleanedOptions;
      validatedAnswerForGrounding = cleanedOptions[parsedIdx];
      finalCorrectAnswer = includeAnswers ? parsedIdx : undefined;
    } else if (questionType === 'true_false') {
      let boolVal: boolean | null = null;
      if (typeof item.correctBoolean === 'boolean') {
        boolVal = item.correctBoolean;
      } else {
        const rawAns = String(item.correctAnswer ?? item.modelAnswer ?? '').trim().toLowerCase();
        if (rawAns === 'true' || rawAns === 't') boolVal = true;
        else if (rawAns === 'false' || rawAns === 'f') boolVal = false;
      }

      if (boolVal === null) {
        rejectedReasons.push(`item_${i}: invalid True/False answer`);
        continue;
      }

      options = ['True', 'False'];
      validatedAnswerForGrounding = boolVal ? 'True' : 'False';
      finalCorrectAnswer = includeAnswers ? validatedAnswerForGrounding : undefined;
    } else if (questionType === 'fill_blank') {
      if (!/_{2,}/.test(qText)) {
        rejectedReasons.push(`item_${i}: fill_blank question missing clear blank (______)`);
        continue;
      }
      const rawAns =
        typeof item.modelAnswer === 'string'
          ? item.modelAnswer.trim()
          : typeof item.correctAnswer === 'string'
          ? item.correctAnswer.trim()
          : '';
      if (!rawAns || rawAns.length > 180 || /^(?:n\/a|none|\.{2,})$/i.test(rawAns)) {
        rejectedReasons.push(`item_${i}: fill_blank missing valid concise answer`);
        continue;
      }
      validatedAnswerForGrounding = rawAns;
      finalCorrectAnswer = includeAnswers ? rawAns : undefined;
    } else {
      // short, long, conceptual, scenario, viva
      if (questionType === 'scenario') {
        const hasScenarioCue =
          /\b(?:suppose|imagine|consider|assume|given\s+that|case|scenario|situation|you\s+are|a\s+(?:student|team|company|developer|user|system|database|server|court|citizen|client|organization|engineer|manager|government|state))\b/i.test(
            qText
          ) || qText.length >= 85;
        if (!hasScenarioCue) {
          rejectedReasons.push(`item_${i}: scenario question lacks situational scenario framing`);
          continue;
        }
      }

      const rawAns =
        typeof item.modelAnswer === 'string'
          ? sanitizeInlineCitationsInText(item.modelAnswer, sourcesList)
          : '';

      if (includeAnswers && rawAns.length < 12) {
        rejectedReasons.push(`item_${i}: missing substantive modelAnswer`);
        continue;
      }

      validatedAnswerForGrounding = rawAns || rawExplanation;
      finalCorrectAnswer = includeAnswers ? rawAns : undefined;
    }

    const sourceReferences = resolveValidatedSourceReferences(
      item,
      qText,
      validatedAnswerForGrounding,
      rawExplanation,
      sourcesList,
      chunks
    );

    if (sourceReferences.length === 0) {
      rejectedReasons.push(`item_${i}: unverified or missing source citation grounding`);
      continue;
    }

    const norm = normalizeQuestionStem(qText);
    seenStems.push({ norm, tokens: new Set(tokenizeAcademicText(norm)) });

    accepted.push({
      id: `q_${ts}_${existingStems.length + accepted.length + 1}`,
      topic: cleanTopic,
      type: questionType,
      difficulty: itemDifficulty,
      question: qText,
      ...(options ? { options } : {}),
      ...(includeAnswers && finalCorrectAnswer !== undefined
        ? { correctAnswer: finalCorrectAnswer }
        : {}),
      ...(includeExplanations ? { explanation: rawExplanation } : {}),
      sourceReferences,
    });
  }

  return { accepted, rejectedReasons, acceptedStems: seenStems };
}

function balanceChunksAcrossDocuments(
  chunks: DocumentChunk[],
  targetDocIds: string[],
  maxTotal: number
): DocumentChunk[] {
  if (chunks.length <= 1 || targetDocIds.length <= 1) {
    return chunks.slice(0, maxTotal);
  }

  const byDoc = new Map<string, DocumentChunk[]>();
  for (const docId of targetDocIds) {
    byDoc.set(docId, []);
  }
  for (const c of chunks) {
    const arr = byDoc.get(c.documentId) || [];
    arr.push(c);
    byDoc.set(c.documentId, arr);
  }

  const orderedGroups = Array.from(byDoc.values()).filter((g) => g.length > 0);
  if (orderedGroups.length <= 1) {
    return chunks.slice(0, maxTotal);
  }

  const balanced: DocumentChunk[] = [];
  const seenIds = new Set<string>();
  const maxGroupLen = orderedGroups.reduce((m, g) => Math.max(m, g.length), 0);

  for (let idx = 0; idx < maxGroupLen && balanced.length < maxTotal; idx++) {
    for (const group of orderedGroups) {
      const c = group[idx];
      if (c && !seenIds.has(c.id)) {
        seenIds.add(c.id);
        balanced.push(c);
        if (balanced.length >= maxTotal) break;
      }
    }
  }

  return balanced;
}

export class QuestionService {
  async getNotebookTopics(
    notebookId: string,
    userId: string,
    documentIds?: string[]
  ): Promise<string[]> {
    const nb = await db.getNotebook(notebookId, userId);
    if (!nb) {
      throw new QuestionGenerationError(
        'Selected notebook not found for your account.',
        404,
        'NOTEBOOK_NOT_FOUND'
      );
    }

    const docs = await db.getAllDocuments(userId, notebookId);
    const completedDocs = docs.filter((d) => d.status === 'COMPLETED');
    if (completedDocs.length === 0) {
      return ['All Topics'];
    }

    const validDocFilter = Array.isArray(documentIds)
      ? documentIds.filter(
          (id) => isValidEntityId(id) && completedDocs.some((d) => d.id === id.trim())
        )
      : [];

    const outlineRows = await db.getDocumentOutlineSummary({
      userId,
      notebookId,
      documentIds: validDocFilter.length > 0 ? validDocFilter : undefined,
    });

    const isGenericHeading = (h: string): boolean => {
      const trimmed = (h || '').trim();
      if (!trimmed || trimmed.length < 3 || trimmed.length > 75) return true;
      return (
        /^(?:document body|overview|untitled|general)$/i.test(trimmed) ||
        /^(?:section|page)\s+\d+$/i.test(trimmed)
      );
    };

    const byDoc = new Map<string, string[]>();
    for (const row of outlineRows) {
      const list = byDoc.get(row.documentId) || [];
      if (!isGenericHeading(row.heading) && !list.includes(row.heading)) {
        list.push(row.heading);
      }
      if (!isGenericHeading(row.section) && !list.includes(row.section)) {
        list.push(row.section);
      }
      byDoc.set(row.documentId, list);
    }

    // Interleave headings round-robin across documents so one large PDF doesn't hide others
    const topicSet = new Set<string>();
    const docTopicLists = Array.from(byDoc.values());
    const maxLen = docTopicLists.reduce((m, l) => Math.max(m, l.length), 0);

    for (let i = 0; i < maxLen && topicSet.size < 22; i++) {
      for (const list of docTopicLists) {
        if (list[i]) {
          topicSet.add(list[i]);
          if (topicSet.size >= 22) break;
        }
      }
    }

    const targetDocsForNames =
      validDocFilter.length > 0
        ? completedDocs.filter((d) => validDocFilter.includes(d.id))
        : completedDocs;

    for (const doc of targetDocsForNames) {
      if (topicSet.size >= 26) break;
      const cleanDocName = doc.originalFileName.replace(/\.[^.]+$/, '').trim();
      if (cleanDocName) {
        topicSet.add(cleanDocName);
      }
    }

    return ['All Topics', ...Array.from(topicSet)];
  }

  private async resolveSelectedDocuments(
    userId: string,
    notebookId: string,
    documentId?: string,
    documentIds?: string[]
  ): Promise<DocumentRecord[]> {
    const allDocs = await db.getAllDocuments(userId, notebookId);
    const requestedIds: string[] = [];

    if (documentId !== undefined) {
      if (!isValidEntityId(documentId)) {
        throw new QuestionGenerationError(
          'Invalid documentId parameter supplied.',
          400,
          'INVALID_DOCUMENT_ID'
        );
      }
      requestedIds.push(documentId.trim());
    }

    if (documentIds !== undefined) {
      if (!Array.isArray(documentIds)) {
        throw new QuestionGenerationError(
          'documentIds must be an array of document IDs.',
          400,
          'INVALID_DOCUMENT_ID'
        );
      }
      for (const id of documentIds) {
        if (!isValidEntityId(id)) {
          throw new QuestionGenerationError(
            'One or more documentIds entries are invalid.',
            400,
            'INVALID_DOCUMENT_ID'
          );
        }
        const trimmed = id.trim();
        if (!requestedIds.includes(trimmed)) {
          requestedIds.push(trimmed);
        }
      }
    }

    if (requestedIds.length > 0) {
      const selected: DocumentRecord[] = [];
      for (const reqId of requestedIds) {
        const matched = allDocs.find((d) => d.id === reqId);
        if (!matched) {
          throw new QuestionGenerationError(
            'One or more selected documents were not found in this notebook for your account.',
            404,
            'DOCUMENT_NOT_FOUND'
          );
        }
        if (matched.status !== 'COMPLETED') {
          throw new QuestionGenerationError(
            `Document "${matched.originalFileName}" is not ready yet (status: ${matched.status}). Only COMPLETED documents can be used.`,
            400,
            'DOCUMENT_NOT_READY'
          );
        }
        selected.push(matched);
      }
      return selected;
    }

    const completedDocs = allDocs.filter((d) => d.status === 'COMPLETED');
    if (completedDocs.length === 0) {
      throw new QuestionGenerationError(
        'No indexed documents found in this notebook yet. Upload at least one document and wait for indexing to complete before generating questions.',
        400,
        'NO_INDEXED_DOCUMENTS'
      );
    }

    return completedDocs;
  }

  private async retrieveGroundedChunks(params: {
    userId: string;
    notebookId: string;
    selectedDocs: DocumentRecord[];
    effectiveTopic: string;
    pageStart?: number;
    pageEnd?: number;
  }): Promise<{
    retrievedResults: RetrievalResult[];
    documentOutlineText?: string;
  }> {
    const { userId, notebookId, selectedDocs, effectiveTopic, pageStart, pageEnd } = params;
    const targetDocIds = selectedDocs.map((d) => d.id);

    // 1. Explicit page-range retrieval
    if (pageStart !== undefined || pageEnd !== undefined) {
      const safeStart = Math.max(1, Math.floor(Number(pageStart) || 1));
      const safeEnd = Math.max(safeStart, Math.floor(Number(pageEnd) || safeStart));
      const pageChunks = await db.getChunksByPageRange({
        userId,
        notebookId,
        documentIds: targetDocIds,
        pageStart: safeStart,
        pageEnd: safeEnd,
        limit: 24,
      });

      if (pageChunks.length === 0) {
        throw new QuestionGenerationError(
          `No indexed text found in pages ${safeStart}–${safeEnd} of the selected documents.`,
          400,
          'NO_MATCHING_SOURCE_MATERIAL'
        );
      }

      const balanced = balanceChunksAcrossDocuments(pageChunks, targetDocIds, 16);
      return {
        retrievedResults: balanced.map((chunk) => ({ chunk, score: 1 })),
      };
    }

    // 2. Check if topic explicitly names one of the selected documents
    const matchedDocByTitle =
      effectiveTopic.length >= 3
        ? selectedDocs.filter((d) => {
            const stem = normalizeDocStem(d.originalFileName);
            const topicNorm = normalizeDocStem(effectiveTopic);
            return (
              normalizeDocName(d.originalFileName) === normalizeDocName(effectiveTopic) ||
              (stem.length >= 3 && stem === topicNorm)
            );
          })
        : [];

    if (effectiveTopic && matchedDocByTitle.length === 0) {
      // Specific topic/chapter/section retrieval via Phase 3 section + hybrid retrieval
      const [sectionChunks, hybridChunks] = await Promise.all([
        db.searchChunksBySectionOrHeading({
          userId,
          notebookId,
          sectionQuery: effectiveTopic,
          documentIds: targetDocIds,
          limit: 14,
        }),
        retriever.retrieveRelevantChunks(effectiveTopic, {
          userId,
          notebookId,
          documentId: targetDocIds.length === 1 ? targetDocIds[0] : undefined,
          candidateDocumentIds: targetDocIds,
          balanceAcrossDocuments: targetDocIds.length >= 2,
          topK: Math.min(20, Math.max(10, targetDocIds.length * 5)),
          threshold: 0.24,
        }),
      ]);

      const mergedMap = new Map<string, RetrievalResult>();
      for (const c of sectionChunks) {
        mergedMap.set(c.id, { chunk: c, score: 0.95 });
      }
      for (const r of hybridChunks) {
        if (!mergedMap.has(r.chunk.id)) {
          mergedMap.set(r.chunk.id, r);
        }
      }

      const merged = Array.from(mergedMap.values());
      const topicTokens = tokenizeAcademicText(effectiveTopic);
      const hasDirectLexicalMatch =
        sectionChunks.length > 0 ||
        topicTokens.length === 0 ||
        merged.some((r) => {
          const hayTokens = new Set(
            tokenizeAcademicText(
              `${r.chunk.heading || ''} ${r.chunk.section || ''} ${r.chunk.text || ''}`
            )
          );
          return topicTokens.some((tok) => {
            if (hayTokens.has(tok)) return true;
            if (tok.length >= 5) {
              for (const h of hayTokens) {
                if (h.startsWith(tok.slice(0, 5)) || tok.startsWith(h.slice(0, 5))) {
                  return true;
                }
              }
            }
            return false;
          });
        });

      const strongSemantic = merged.some((r) => r.score >= 0.48);

      if (merged.length === 0 || (!hasDirectLexicalMatch && !strongSemantic)) {
        throw new QuestionGenerationError(
          `No matching source material found for topic "${effectiveTopic}" in the selected notebook documents. Please choose an available topic or switch to "All Topics".`,
          400,
          'NO_MATCHING_SOURCE_MATERIAL'
        );
      }

      const balancedChunks = balanceChunksAcrossDocuments(
        merged.map((m) => m.chunk),
        targetDocIds,
        16
      );
      const balancedResults = balancedChunks.map(
        (chunk) => mergedMap.get(chunk.id) || { chunk, score: 0.5 }
      );

      return { retrievedResults: balancedResults };
    }

    // 3. Whole-document / 'All Topics' / specific document name overview sampling
    const overviewTargetIds =
      matchedDocByTitle.length > 0 ? matchedDocByTitle.map((d) => d.id) : targetDocIds;

    const [outlineRows, overviewChunks] = await Promise.all([
      db.getDocumentOutlineSummary({
        userId,
        notebookId,
        documentIds: overviewTargetIds,
      }),
      db.getNotebookOverviewChunks({
        userId,
        notebookId,
        documentIds: overviewTargetIds,
        maxTotalChunks: Math.min(28, Math.max(12, overviewTargetIds.length * 7)),
      }),
    ]);

    if (overviewChunks.length === 0) {
      throw new QuestionGenerationError(
        'No extracted text chunks are available in the selected documents yet.',
        400,
        'NO_INDEXED_CHUNKS'
      );
    }

    const balancedOverview = balanceChunksAcrossDocuments(overviewChunks, overviewTargetIds, 18);

    let documentOutlineText: string | undefined;
    if (outlineRows.length > 0) {
      documentOutlineText = outlineRows
        .slice(0, 35)
        .map((r) => {
          const range =
            r.firstPage === r.lastPage ? `Page ${r.firstPage}` : `Pages ${r.firstPage}–${r.lastPage}`;
          const secLabel =
            r.heading && r.heading !== r.section
              ? `${r.section} — ${r.heading}`
              : r.heading || r.section;
          return `- ${r.fileName} (${r.totalPages} pages total) | ${secLabel} | ${range}`;
        })
        .join('\n');
    }

    return {
      retrievedResults: balancedOverview.map((chunk) => ({ chunk, score: 0.92 })),
      documentOutlineText,
    };
  }

  private buildResponseSchema(questionType: QuestionType): Record<string, any> {
    const itemProperties: Record<string, any> = {
      topic: {
        type: Type.STRING,
        description: 'Specific concept, section, or heading covered by the question.',
      },
      difficulty: {
        type: Type.STRING,
        description: 'Exact difficulty level: "easy", "medium", or "hard".',
      },
      question: {
        type: Type.STRING,
        description:
          questionType === 'fill_blank'
            ? 'Complete sentence containing a clear blank written as ______. Grounded in the source excerpts.'
            : questionType === 'scenario'
            ? 'Realistic academic/applied scenario question grounded strictly in concepts from the source excerpts.'
            : 'Clear, unambiguous exam question strictly grounded in the source excerpts.',
      },
      explanation: {
        type: Type.STRING,
        description:
          'Concise educational explanation grounded in the excerpts (may note concept & document context).',
      },
      sourceNumbers: {
        type: Type.ARRAY,
        items: { type: Type.INTEGER },
        description:
          'One or more 1-based [SOURCE N] excerpt index numbers from the prompt that directly support this question and answer.',
      },
    };

    const required = ['topic', 'difficulty', 'question', 'explanation', 'sourceNumbers'];

    if (questionType === 'mcq') {
      itemProperties.options = {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Exactly 4 distinct, non-empty plausible answer choices.',
      };
      itemProperties.correctIndex = {
        type: Type.INTEGER,
        description: 'Exact 0-based integer index (0, 1, 2, or 3) of the single right option.',
      };
      required.push('options', 'correctIndex');
    } else if (questionType === 'true_false') {
      itemProperties.correctBoolean = {
        type: Type.BOOLEAN,
        description: 'Boolean true if the statement is true according to the excerpts, false otherwise.',
      };
      required.push('correctBoolean');
    } else {
      itemProperties.modelAnswer = {
        type: Type.STRING,
        description:
          questionType === 'fill_blank'
            ? 'The exact concise word or phrase that fills in the ______ blank.'
            : 'Accurate model answer and marking key points strictly grounded in the excerpts.',
      };
      required.push('modelAnswer');
    }

    return {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: itemProperties,
        required,
      },
    };
  }

  private async callGeminiForQuestions(params: {
    client: { models: { generateContent: (params: any) => Promise<any> } };
    prompt: string;
    systemInstruction: string;
    questionType: QuestionType;
    requestedCount: number;
    retryBaseDelayMs: number;
  }): Promise<string> {
    const {
      client,
      prompt,
      systemInstruction,
      questionType,
      requestedCount,
      retryBaseDelayMs,
    } = params;

    const responseSchema = this.buildResponseSchema(questionType);
    const complexityBonus = ['long', 'scenario', 'conceptual'].includes(questionType) ? 8000 : 0;
    const timeoutMs = Math.min(75000, Math.max(30000, 28000 + requestedCount * 1600 + complexityBonus));

    const MAX_RETRY_PASSES = 2;
    const TIME_BUDGET_MS = Math.max(45_000, timeoutMs + 20_000);
    const startTime = Date.now();
    const models = getGeminiTextModels();
    let lastError: AIServiceError | null = null;
    let lastRetryAfterMs: number | undefined;

    for (let pass = 0; pass <= MAX_RETRY_PASSES; pass++) {
      if (Date.now() - startTime >= TIME_BUDGET_MS) break;

      if (pass > 0) {
        const delayMs = getRetryDelayMs(pass - 1, retryBaseDelayMs, lastRetryAfterMs, 15_000);
        if (Date.now() - startTime + delayMs > TIME_BUDGET_MS) break;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      let sawRetryableInPass = false;

      for (const modelName of models) {
        if (Date.now() - startTime >= TIME_BUDGET_MS) break;

        try {
          const genConfig: Record<string, any> = {
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema,
            abortSignal: AbortSignal.timeout(timeoutMs),
          };

          if (modelName.startsWith('gemini-4-')) {
            genConfig.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
          } else {
            genConfig.temperature = 0.25;
          }

          const response: any = await client.models.generateContent({
            model: modelName,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: genConfig,
          });

          const text = (response?.text || '').trim();
          if (text) {
            return text;
          }
        } catch (err: any) {
          const classified = classifyGeminiError(err);
          lastError = classified;

          // Fail fast only on global auth / malformed-request errors; allow 404 model fallback
          if (
            classified.code === 'GEMINI_API_KEY_MISSING' ||
            classified.code === 'GEMINI_API_KEY_INVALID' ||
            classified.code === 'GEMINI_INVALID_REQUEST'
          ) {
            throw classified;
          }

          if (classified.retryAfterMs) {
            lastRetryAfterMs = Math.max(lastRetryAfterMs || 0, classified.retryAfterMs);
          }
          if (classified.retryable) {
            sawRetryableInPass = true;
          }
        }
      }

      if (!sawRetryableInPass) {
        break;
      }
    }

    if (lastError) throw lastError;
    throw new AIServiceError(
      'Gemini returned an empty question set. Please retry.',
      502,
      'GEMINI_UNAVAILABLE',
      true
    );
  }

  private getTypeGuidelines(questionType: QuestionType): string {
    switch (questionType) {
      case 'mcq':
        return (
          'multiple-choice questions with EXACTLY 4 distinct, non-empty options and an unambiguous single correct answer index (0 to 3).'
        );
      case 'true_false':
        return (
          'True/False verification statements grounded strictly in the provided text with an unambiguous boolean answer (correctBoolean).'
        );
      case 'fill_blank':
        return (
          'fill-in-the-blank questions where each question includes an explicit blank written as ______ and an exact, concise missing key term/phrase in modelAnswer.'
        );
      case 'short':
        return (
          'short-answer exam questions (3–5 marks style) requiring concise, accurate model answers grounded in the text.'
        );
      case 'long':
        return (
          'long-answer essay/analytical questions (8–10 marks style) with comprehensive, structured model answers covering definitions, mechanisms, and key points from the excerpts.'
        );
      case 'conceptual':
        return (
          'deep conceptual "why/how" understanding questions testing underlying principles, comparisons, and edge cases from the excerpts.'
        );
      case 'scenario':
        return (
          'applied scenario-based questions starting with a concrete situation/case ("Suppose...", "Consider...", "A system/team/student faces...") that students solve using concepts strictly from the excerpts.'
        );
      case 'viva':
        return (
          'oral viva voce examination questions with crisp, direct spoken-style model answers and clear academic explanations.'
        );
    }
  }

  async generateQuestions(options: GenerateQuestionsOptions): Promise<GenerateQuestionsResult> {
    const {
      userId,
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
      clientOverride,
      retryBaseDelayMs = 900,
    } = options;

    if (!isValidEntityId(userId) || !isValidEntityId(notebookId)) {
      throw new QuestionGenerationError(
        'Valid userId and notebookId are required.',
        400,
        'INVALID_PARAMS'
      );
    }

    if (!VALID_QUESTION_TYPES.includes(questionType)) {
      throw new QuestionGenerationError(
        `Unsupported questionType "${questionType}". Valid types: ${VALID_QUESTION_TYPES.join(', ')}.`,
        400,
        'INVALID_QUESTION_TYPE'
      );
    }

    if (!VALID_DIFFICULTIES.includes(difficulty)) {
      throw new QuestionGenerationError(
        `Unsupported difficulty "${difficulty}". Valid difficulties: ${VALID_DIFFICULTIES.join(', ')}.`,
        400,
        'INVALID_DIFFICULTY'
      );
    }

    const nb = await db.getNotebook(notebookId, userId);
    if (!nb) {
      throw new QuestionGenerationError(
        'Selected notebook not found for your account.',
        404,
        'NOTEBOOK_NOT_FOUND'
      );
    }

    const safeCount = Math.max(1, Math.min(Math.floor(Number(count) || 5), 20));
    const selectedDocs = await this.resolveSelectedDocuments(
      userId,
      notebookId,
      documentId,
      documentIds
    );

    const rawTopic = (chapterOrSection || topic || 'All Topics').trim();
    const effectiveTopic = rawTopic && rawTopic !== 'All Topics' ? rawTopic : '';

    const { retrievedResults, documentOutlineText } = await this.retrieveGroundedChunks({
      userId,
      notebookId,
      selectedDocs,
      effectiveTopic,
      pageStart,
      pageEnd,
    });

    const constructedContext = contextBuilder.buildContext(retrievedResults, {
      query: effectiveTopic || nb.title,
      documentOutline: documentOutlineText,
    });

    const includedCount = constructedContext.sourcesList.length;
    if (includedCount === 0 || !constructedContext.contextString.trim()) {
      throw new QuestionGenerationError(
        'Unable to construct grounded document context from the selected material.',
        400,
        'NO_MATCHING_SOURCE_MATERIAL'
      );
    }

    const contextChunks = retrievedResults.slice(0, includedCount).map((r) => r.chunk);
    const typeDescription = this.getTypeGuidelines(questionType);

    const difficultyInstruction =
      difficulty === 'mixed'
        ? `Vary difficulty across a balanced mix of "easy", "medium", and "hard" questions, setting each item's exact "difficulty" field accurately.`
        : `Set every question's "difficulty" field to "${difficulty}" and calibrate cognitive complexity to ${difficulty} difficulty.`;

    const buildSystemInstruction = (neededCount: number) =>
      `You are an expert university examiner creating ${neededCount} unique ${questionType.replace('_', '/')} questions (${typeDescription}) strictly grounded in the provided [SOURCE N] document excerpts for "${nb.title}".\n\n` +
      `STRICT GROUNDING & QUALITY RULES:\n` +
      `1. Generate EXACTLY ${neededCount} distinct, non-overlapping questions using ONLY facts found in the provided [SOURCE 1..${includedCount}] excerpts.\n` +
      `2. ${difficultyInstruction}\n` +
      `3. Set "sourceNumbers" on every item to the 1-based [SOURCE N] index numbers (between 1 and ${includedCount}) that directly prove both the question and its answer. NEVER invent source numbers.\n` +
      `4. NEVER fabricate facts, numbers, filenames, or page references outside the excerpts.\n` +
      `5. In "explanation", explain clearly why the answer is right using concepts from the excerpts.\n` +
      (questionType === 'mcq'
        ? `6. Every MCQ MUST have 4 distinct, non-empty options and an exact 0-based integer "correctIndex" (0, 1, 2, or 3).`
        : questionType === 'true_false'
        ? `6. Every True/False item MUST state a clear verifiable claim and set boolean "correctBoolean".`
        : questionType === 'fill_blank'
        ? `6. Every Fill-in-the-Blank item MUST contain "______" in "question" and the exact concise missing phrase in "modelAnswer".`
        : questionType === 'scenario'
        ? `6. Every Scenario item MUST open with a concrete real-world or technical scenario before asking the analytical question, with a thorough "modelAnswer".`
        : `6. Provide an accurate, substantive "modelAnswer" grounded in the cited excerpts.`);

    const topicConstraint = effectiveTopic
      ? `Focus Topic / Section: "${effectiveTopic}"\n`
      : '';
    const multiDocHint =
      selectedDocs.length >= 2
        ? `Selected Documents (${selectedDocs.length}): ${selectedDocs
            .map((d) => d.originalFileName)
            .join(', ')} — draw questions across these documents.\n`
        : `Selected Document: ${selectedDocs[0].originalFileName}\n`;

    const buildPrompt = (neededCount: number, avoidStems: string[] = []) => {
      const avoidSection =
        avoidStems.length > 0
          ? `\nDO NOT repeat or paraphrase any of these already-generated questions:\n${avoidStems
              .map((s, idx) => `${idx + 1}. ${s}`)
              .join('\n')}\n`
          : '';

      return (
        `Notebook: ${nb.title} (${nb.code})\n` +
        multiDocHint +
        topicConstraint +
        `Requested count: ${neededCount}\n` +
        `Question type: ${questionType}\n` +
        `Difficulty: ${difficulty}\n` +
        avoidSection +
        `\n[INDEXED COURSE DOCUMENT EXCERPTS]\n${constructedContext.contextString}\n\n` +
        `Return a valid JSON array of ${neededCount} unique, strictly verified questions matching the schema.`
      );
    };

    const parseArrayFromRaw = (raw: string): any[] => {
      try {
        const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
        return [];
      } catch {
        throw new AIServiceError(
          'Gemini returned malformed JSON while generating questions. Please retry.',
          502,
          'GEMINI_UNAVAILABLE',
          true
        );
      }
    };

    const client = clientOverride || getGeminiClientOrThrow();

    // Pass 1
    const rawJson1 = await this.callGeminiForQuestions({
      client,
      prompt: buildPrompt(safeCount),
      systemInstruction: buildSystemInstruction(safeCount),
      questionType,
      requestedCount: safeCount,
      retryBaseDelayMs,
    });

    const parsed1 = parseArrayFromRaw(rawJson1);
    if (parsed1.length === 0) {
      throw new AIServiceError(
        'Unable to generate questions from the selected notebook documents. Please try again.',
        502,
        'GEMINI_UNAVAILABLE',
        true
      );
    }

    const validation1 = validateGeneratedQuestions({
      rawItems: parsed1,
      questionType,
      requestedDifficulty: difficulty,
      defaultTopic: effectiveTopic || nb.title,
      includeAnswers,
      includeExplanations,
      sourcesList: constructedContext.sourcesList,
      chunks: contextChunks,
      maxCount: safeCount,
    });

    let allAccepted = validation1.accepted;
    let currentStems = validation1.acceptedStems;

    // Bounded Pass 2 repair/top-up when initial validation rejected items
    if (allAccepted.length < safeCount) {
      const deficit = safeCount - allAccepted.length;
      try {
        const rawJson2 = await this.callGeminiForQuestions({
          client,
          prompt: buildPrompt(
            deficit,
            allAccepted.map((q) => q.question)
          ),
          systemInstruction: buildSystemInstruction(deficit),
          questionType,
          requestedCount: deficit,
          retryBaseDelayMs,
        });
        const parsed2 = parseArrayFromRaw(rawJson2);
        if (parsed2.length > 0) {
          const validation2 = validateGeneratedQuestions({
            rawItems: parsed2,
            questionType,
            requestedDifficulty: difficulty,
            defaultTopic: effectiveTopic || nb.title,
            includeAnswers,
            includeExplanations,
            sourcesList: constructedContext.sourcesList,
            chunks: contextChunks,
            existingStems: currentStems,
            maxCount: deficit,
          });
          allAccepted = [...allAccepted, ...validation2.accepted];
          currentStems = validation2.acceptedStems;
        }
      } catch (repairErr: any) {
        if (allAccepted.length === 0) {
          throw repairErr;
        }
        // If we already have verified questions, keep them and disclose the shortfall cleanly
      }
    }

    if (allAccepted.length === 0) {
      throw new AIServiceError(
        'Generated questions did not pass strict grounding and format validation. Please retry or select a broader topic.',
        502,
        'GEMINI_UNAVAILABLE',
        true
      );
    }

    const topics = await this.getNotebookTopics(
      notebookId,
      userId,
      selectedDocs.map((d) => d.id)
    );

    const shortfallNotice =
      allAccepted.length < safeCount
        ? `Generated ${allAccepted.length} of ${safeCount} requested verified questions because some candidate items did not pass strict source-grounding or uniqueness validation.`
        : undefined;

    return {
      questions: allAccepted,
      topics,
      groundedDocumentCount: selectedDocs.length,
      sourceDocuments: selectedDocs.map((d) => ({
        id: d.id,
        originalFileName: d.originalFileName,
        totalPages: d.totalPages,
      })),
      requestedCount: safeCount,
      generatedCount: allAccepted.length,
      ...(shortfallNotice ? { shortfallNotice } : {}),
    };
  }
}

export const questionService = new QuestionService();
