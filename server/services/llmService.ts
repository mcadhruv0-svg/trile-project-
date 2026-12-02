import { ThinkingLevel, Type } from '@google/genai';
import { config } from '../config';
import { AnswerMode, GroundedCitation, GroundingStatus } from '../db/models';
import { ConstructedContext } from './contextBuilder';
import {
  AIServiceError,
  classifyGeminiError,
  getGeminiClientOrThrow,
  getGeminiTextModels,
  getRetryDelayMs,
} from './aiClient';

export interface ChatHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LLMGenerationOptions {
  query: string;
  context?: ConstructedContext;
  docName?: string;
  history?: ChatHistoryMessage[];
  mode?: AnswerMode;
  clientOverride?: {
    models: {
      generateContent: (params: any) => Promise<any>;
    };
  };
  retryBaseDelayMs?: number;
}

export interface LLMResponse {
  answer: string;
  isGrounded: boolean;
  insufficientInfo: boolean;
  groundingStatus?: GroundingStatus;
  validatedSources?: GroundedCitation[];
  answerMode?: AnswerMode;
}

interface StructuredAnswerPayload {
  answerMarkdown: string;
  groundingStatus: GroundingStatus;
  usedDocumentEvidence?: boolean;
  citedSources: Array<{
    sourceNumber?: number;
    documentName?: string;
    pageStart?: number;
    pageEnd?: number;
  }>;
}

const EMPTY_CONTEXT: ConstructedContext = {
  contextString: '',
  sourcesList: [],
  totalTokensEstimate: 0,
};

const GROUNDED_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    answerMarkdown: {
      type: Type.STRING,
      description:
        'Natural, conversational Markdown answer strictly grounded in the provided document excerpts, citing [DocumentName, Page X] inline where supported.',
    },
    groundingStatus: {
      type: Type.STRING,
      description:
        'Exact grounding classification: "grounded" (fully supported), "partial" (some claims supported and missing parts explicitly noted), "unsupported" (question topic contradicts or is outside all excerpts), or "insufficient" (excerpts lack needed details).',
    },
    citedSources: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sourceNumber: { type: Type.INTEGER },
          documentName: { type: Type.STRING },
          pageStart: { type: Type.INTEGER },
          pageEnd: { type: Type.INTEGER },
        },
        required: ['sourceNumber', 'documentName', 'pageStart', 'pageEnd'],
      },
      description:
        'Only the exact supporting sources from [SUPPORTING COURSE DOCUMENT EXCERPTS] used in answerMarkdown. Must be empty [] when groundingStatus is "unsupported" or "insufficient".',
    },
  },
  required: ['answerMarkdown', 'groundingStatus', 'citedSources'],
};

const COMBINED_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    answerMarkdown: {
      type: Type.STRING,
      description:
        'Natural, helpful Markdown answer that clearly separates evidence from the uploaded documents (with [DocumentName, Page X] inline citations) and additional general knowledge/examples.',
    },
    usedDocumentEvidence: {
      type: Type.BOOLEAN,
      description:
        'True only if answerMarkdown actually uses supported facts from [SUPPORTING COURSE DOCUMENT EXCERPTS]. False if none of the excerpts were relevant.',
    },
    citedSources: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sourceNumber: { type: Type.INTEGER },
          documentName: { type: Type.STRING },
          pageStart: { type: Type.INTEGER },
          pageEnd: { type: Type.INTEGER },
        },
        required: ['sourceNumber', 'documentName', 'pageStart', 'pageEnd'],
      },
      description:
        'Only the exact supporting sources from [SUPPORTING COURSE DOCUMENT EXCERPTS] used in the document-evidence portion. Must be empty [] if usedDocumentEvidence is false.',
    },
  },
  required: ['answerMarkdown', 'usedDocumentEvidence', 'citedSources'],
};

const FULL_REFUSAL_PATTERNS = [
  /^the uploaded documents in this notebook do not contain/i,
  /^the provided documents do not contain/i,
  /^i cannot answer this question based on/i,
  /^none of the (provided|uploaded) (documents|excerpts|sources)/i,
  /^there is no (information|mention|evidence|detail) in the (provided|uploaded)/i,
];

const BROAD_INSUFFICIENCY_PHRASES = [
  'do not contain enough information',
  'do not contain enough relevant information',
  'do not contain information',
  'does not contain enough information',
  'does not contain information',
  'not mentioned in the provided',
  'not mentioned in the uploaded',
  'not covered in the provided',
  'not covered in the uploaded',
  'not discussed in the provided',
  'not discussed in the uploaded',
  'outside the scope of the provided',
  'outside the scope of the uploaded',
  'nothing in the provided',
  'nothing in the uploaded',
  'none of the excerpts',
  'cannot answer this question based on',
  'cannot be answered from the provided',
  'cannot be determined from the provided',
  'do not provide information about',
  'does not provide information about',
  'does not cover',
  'do not cover',
];

const PURE_GREETING_RE =
  /^(?:(?:hi+|hello+|hey+|hiya|howdy|greetings|hola|namaste|yo|good\s+(?:morning|afternoon|evening))(?:\s+(?:there|studyai|ai|tutor|assistant|bot|friend))?)(?:\s+(?:how\s+are\s+you(?:\s+doing)?|how'?s\s+it\s+going|how\s+do\s+you\s+do|what'?s\s+up|whatsup|sup|nice\s+to\s+meet\s+you|good\s+to\s+see\s+you))?$/i;

const STANDALONE_SMALLTALK_RE =
  /^(?:how\s+are\s+you(?:\s+doing)?|how'?s\s+it\s+going|what'?s\s+up|whatsup|who\s+are\s+you|start|help)$/i;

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

function matchesSourceDocInAnswer(answerLower: string, answerStemNormalized: string, docName: string): boolean {
  const full = normalizeDocName(docName);
  if (full && answerLower.includes(full)) {
    return true;
  }
  const stem = normalizeDocStem(docName);
  return stem.length >= 4 && answerStemNormalized.includes(stem);
}

function pageOverlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  const minA = Math.min(aStart, aEnd);
  const maxA = Math.max(aStart, aEnd);
  const minB = Math.min(bStart, bEnd);
  const maxB = Math.max(bStart, bEnd);
  return minA <= maxB && minB <= maxA;
}

export function trimBoundedHistory(
  history?: ChatHistoryMessage[],
  currentQuery?: string
): Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> {
  if (!history || history.length === 0) return [];

  const valid = history.filter(
    (m) => m && typeof m.content === 'string' && m.content.trim().length > 0
  );

  // Deduplicate if caller included the current prompt at the end of history
  const normalizedCurrent = (currentQuery || '').trim().toLowerCase();
  const deduped =
    normalizedCurrent &&
    valid.length > 0 &&
    valid[valid.length - 1].role === 'user' &&
    valid[valid.length - 1].content.trim().toLowerCase() === normalizedCurrent
      ? valid.slice(0, -1)
      : valid;

  const sliced = deduped.slice(-config.MAX_CHAT_HISTORY_TURNS);

  const selectedReversed: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  let charBudget = config.MAX_CHAT_HISTORY_CHARS;

  for (let i = sliced.length - 1; i >= 0; i--) {
    const item = sliced[i];
    const cleanText = item.content.trim();
    const maxSingleTurn = item.role === 'assistant' ? 1200 : 500;
    const truncated =
      cleanText.length > maxSingleTurn ? `${cleanText.slice(0, maxSingleTurn - 3)}...` : cleanText;

    if (charBudget - truncated.length < 0 && selectedReversed.length > 0) {
      break;
    }

    charBudget -= truncated.length;
    selectedReversed.push({
      role: item.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: truncated }],
    });
  }

  return selectedReversed.reverse();
}

export class LLMService {
  isGreeting(query: string): boolean {
    const normalized = (query || '')
      .trim()
      .toLowerCase()
      .replace(/[!?.,:;'"()\-–—]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!normalized || normalized.length > 60) {
      return false;
    }

    return PURE_GREETING_RE.test(normalized) || STANDALONE_SMALLTALK_RE.test(normalized);
  }

  generateGreetingResponse(docName?: string, query?: string): LLMResponse {
    const normalized = (query || '').trim().toLowerCase();
    const asksStatus = /how\s+are\s+you|how'?s\s+it\s+going|what'?s\s+up|whatsup/.test(normalized);
    const asksIdentity = /who\s+are\s+you/.test(normalized);

    let answer: string;
    if (asksIdentity) {
      answer = docName
        ? `I'm your StudyAI assistant! I can explain any concept in plain language, walk through examples, or answer questions straight from **${docName}**. What are we working on today?`
        : `I'm your StudyAI assistant! Ask me anything—from everyday study questions and coding help to questions about any notes or PDFs you upload.`;
    } else if (asksStatus) {
      answer = docName
        ? `Doing great, thanks for asking! What would you like to explore today—a general topic or something from **${docName}**?`
        : `Doing great, thanks for asking! What can I help you learn or figure out today?`;
    } else {
      answer = docName
        ? `Hey there! How can I help you today? Feel free to ask about **${docName}** or any topic you're studying.`
        : `Hey there! How can I help you today? Feel free to ask any question or upload notes you'd like to study together.`;
    }

    return {
      answer,
      isGrounded: false,
      insufficientInfo: false,
      validatedSources: [],
      answerMode: 'general',
    };
  }

  private parseStructuredPayload(rawText: string): StructuredAnswerPayload | null {
    const trimmed = (rawText || '').trim();
    if (!trimmed) return null;

    let candidateJson = trimmed;
    const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fenceMatch && fenceMatch[1]) {
      candidateJson = fenceMatch[1].trim();
    }

    if (!candidateJson.startsWith('{')) {
      return null;
    }

    try {
      const parsed = JSON.parse(candidateJson);
      if (parsed && typeof parsed.answerMarkdown === 'string') {
        const rawStatus = String(parsed.groundingStatus || '').toLowerCase().trim();
        const groundingStatus: GroundingStatus =
          rawStatus === 'partial' || rawStatus === 'unsupported' || rawStatus === 'insufficient'
            ? rawStatus
            : 'grounded';
        const citedSources = Array.isArray(parsed.citedSources) ? parsed.citedSources : [];
        const usedDocumentEvidence =
          typeof parsed.usedDocumentEvidence === 'boolean'
            ? parsed.usedDocumentEvidence
            : undefined;

        return {
          answerMarkdown: parsed.answerMarkdown.trim(),
          groundingStatus,
          usedDocumentEvidence,
          citedSources,
        };
      }
    } catch {
      return null;
    }

    return null;
  }

  /**
   * Validates cited sources & inline citations strictly against context.sourcesList,
   * preventing invented page numbers, hallucinated documents, or misleading citations on
   * unsupported/insufficient answers.
   */
  validateGroundingAndCitations(
    rawText: string,
    context: ConstructedContext,
    mode: 'document' | 'combined' = 'document'
  ): LLMResponse {
    const sourcesList = context.sourcesList || [];
    const parsed = this.parseStructuredPayload(rawText);

    let answerMarkdown = (parsed ? parsed.answerMarkdown : rawText).trim();
    let status: GroundingStatus = parsed ? parsed.groundingStatus : 'grounded';

    const validSourcesByDoc = new Map<string, typeof sourcesList>();
    const docNamesByStem = new Map<string, Set<string>>();
    for (const s of sourcesList) {
      const key = normalizeDocName(s.docName);
      const arr = validSourcesByDoc.get(key) || [];
      arr.push(s);
      validSourcesByDoc.set(key, arr);

      const stem = normalizeDocStem(s.docName);
      if (stem.length >= 3) {
        const set = docNamesByStem.get(stem) || new Set<string>();
        set.add(key);
        docNamesByStem.set(stem, set);
      }
    }

    const resolveSourcesForDocLabel = (rawDoc: string): typeof sourcesList | undefined => {
      const exactKey = normalizeDocName(rawDoc);
      const exactMatch = validSourcesByDoc.get(exactKey);
      if (exactMatch && exactMatch.length > 0) {
        return exactMatch;
      }
      const stem = normalizeDocStem(rawDoc);
      const stemTargets = docNamesByStem.get(stem);
      if (stemTargets && stemTargets.size === 1) {
        const [onlyDocKey] = Array.from(stemTargets);
        return validSourcesByDoc.get(onlyDocKey);
      }
      return undefined;
    };

    const matchedInlineSources: GroundedCitation[] = [];
    const seenInlineKeys = new Set<string>();

    // Validate inline [DocumentName, Page X] citations strictly against retrieved chunks
    answerMarkdown = answerMarkdown
      .replace(
        /\[([^\]\n,;]+?),\s*(?:Pages?\s*|pp?\.\s*)?(\d+)(?:\s*[-–]\s*(\d+))?\]/gi,
        (fullMatch, rawDoc, rawP1, rawP2) => {
          const matchingList = resolveSourcesForDocLabel(rawDoc);
          if (!matchingList || matchingList.length === 0) {
            return '';
          }

          const p1 = parseInt(rawP1, 10);
          const p2 = rawP2 ? parseInt(rawP2, 10) : p1;
          const matchedSource = matchingList.find((s) =>
            pageOverlaps(p1, p2, s.pageStart, s.pageEnd)
          );

          if (!matchedSource) {
            // Strip unverified/out-of-range page references instead of fabricating another page number
            return '';
          }

          const key = `${matchedSource.documentId}:${matchedSource.pageStart}:${matchedSource.pageEnd}`;
          if (!seenInlineKeys.has(key)) {
            seenInlineKeys.add(key);
            matchedInlineSources.push(this.toGroundedCitation(matchedSource));
          }
          return fullMatch;
        }
      )
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+([.,;:])/g, '$1')
      .trim();

    const validatedStructured: GroundedCitation[] = [];
    const seenStructuredKeys = new Set<string>();

    if (parsed && Array.isArray(parsed.citedSources)) {
      for (const cited of parsed.citedSources) {
        let matched: (typeof sourcesList)[number] | undefined;

        if (
          typeof cited.sourceNumber === 'number' &&
          cited.sourceNumber >= 1 &&
          cited.sourceNumber <= sourcesList.length
        ) {
          const byIndex = sourcesList[cited.sourceNumber - 1];
          const matchesDocLabel =
            !cited.documentName ||
            normalizeDocName(cited.documentName) === normalizeDocName(byIndex.docName) ||
            normalizeDocStem(cited.documentName) === normalizeDocStem(byIndex.docName);

          const p1 = typeof cited.pageStart === 'number' ? cited.pageStart : byIndex.pageStart;
          const p2 = typeof cited.pageEnd === 'number' ? cited.pageEnd : p1;
          const matchesPage = pageOverlaps(p1, p2, byIndex.pageStart, byIndex.pageEnd);

          if (matchesDocLabel && matchesPage) {
            matched = byIndex;
          }
        }

        if (!matched && cited.documentName) {
          const candidates = resolveSourcesForDocLabel(cited.documentName) || [];
          if (candidates.length > 0 && typeof cited.pageStart === 'number') {
            const p1 = Number(cited.pageStart);
            const p2 = Number(cited.pageEnd || p1);
            matched = candidates.find((c) => pageOverlaps(p1, p2, c.pageStart, c.pageEnd));
          }
        }

        if (matched) {
          const key = `${matched.documentId}:${matched.pageStart}:${matched.pageEnd}`;
          if (!seenStructuredKeys.has(key)) {
            seenStructuredKeys.add(key);
            validatedStructured.push(this.toGroundedCitation(matched));
          }
        }
      }
    }

    const lower = answerMarkdown.toLowerCase();
    const answerStemNormalized = normalizeDocStem(answerMarkdown);
    const hasInlineDocMention = sourcesList.some((s) =>
      matchesSourceDocInAnswer(lower, answerStemNormalized, s.docName)
    );

    let finalSources: GroundedCitation[] =
      validatedStructured.length > 0 ? validatedStructured : matchedInlineSources;

    if (mode === 'combined') {
      const usedEvidence =
        parsed?.usedDocumentEvidence !== undefined
          ? parsed.usedDocumentEvidence
          : finalSources.length > 0;

      if (!usedEvidence) {
        finalSources = [];
      } else if (finalSources.length === 0 && hasInlineDocMention) {
        finalSources = sourcesList
          .filter((s) => matchesSourceDocInAnswer(lower, answerStemNormalized, s.docName))
          .map((s) => this.toGroundedCitation(s));
      }

      if (finalSources.length === 0) {
        answerMarkdown = answerMarkdown
          .replace(/\s*\[[^\]\n,;]+?,\s*(?:Pages?\s*|pp?\.\s*)?\d+(?:\s*[-–]\s*\d+)?\]/gi, '')
          .replace(/[ \t]{2,}/g, ' ')
          .trim();
      }

      return {
        answer: answerMarkdown,
        isGrounded: finalSources.length > 0,
        insufficientInfo: false,
        groundingStatus: finalSources.length > 0 ? 'grounded' : 'insufficient',
        validatedSources: finalSources,
        answerMode: 'combined',
      };
    }

    // Strict DOCUMENT mode validation
    const startsWithRefusal = FULL_REFUSAL_PATTERNS.some((re) => re.test(answerMarkdown));
    const hasBroadRefusalPhrase = BROAD_INSUFFICIENCY_PHRASES.some((phrase) =>
      lower.includes(phrase)
    );

    if (status === 'unsupported' || status === 'insufficient' || startsWithRefusal) {
      finalSources = [];
      if (status !== 'unsupported') {
        status = 'insufficient';
      }
    } else if (hasBroadRefusalPhrase && finalSources.length === 0 && !hasInlineDocMention) {
      status = 'insufficient';
      finalSources = [];
    } else if (status === 'partial') {
      if (finalSources.length === 0 && hasInlineDocMention) {
        finalSources = sourcesList
          .filter((s) => matchesSourceDocInAnswer(lower, answerStemNormalized, s.docName))
          .map((s) => this.toGroundedCitation(s));
      }
      if (finalSources.length === 0) {
        status = 'insufficient';
      }
    } else {
      // status === 'grounded'
      if (finalSources.length === 0) {
        if (hasBroadRefusalPhrase) {
          status = 'insufficient';
        } else if (hasInlineDocMention) {
          finalSources = sourcesList
            .filter((s) => matchesSourceDocInAnswer(lower, answerStemNormalized, s.docName))
            .map((s) => this.toGroundedCitation(s));
        } else {
          // Never fabricate or arbitrarily attach sourcesList[0] when no verifiable citation was produced
          status = 'insufficient';
        }
      }
    }

    const isInsufficient = status === 'unsupported' || status === 'insufficient';
    if (isInsufficient) {
      answerMarkdown = answerMarkdown
        .replace(/\s*\[[^\]\n,;]+?,\s*(?:Pages?\s*)?\d+(?:\s*[-–]\s*\d+)?\]/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
    }

    return {
      answer: answerMarkdown,
      isGrounded: !isInsufficient,
      insufficientInfo: isInsufficient,
      groundingStatus: status,
      validatedSources: isInsufficient ? [] : finalSources,
      answerMode: 'document',
    };
  }

  private toGroundedCitation(s: ConstructedContext['sourcesList'][number]): GroundedCitation {
    return {
      documentId: s.documentId,
      docName: s.docName,
      pageStart: s.pageStart,
      pageEnd: s.pageEnd,
      section: s.section,
      snippet: s.snippet,
      score: s.score,
    };
  }

  private buildSystemInstruction(mode: AnswerMode): string {
    if (mode === 'general') {
      return (
        `You are StudyAI, a friendly, sharp, conversational AI assistant and study companion.\n\n` +
        `STYLE & HELPFULNESS:\n` +
        `- Respond naturally like ChatGPT: warm, clear, direct, and easy to read.\n` +
        `- Answer the actual question right away without robotic introductions, filler, or repetitive boilerplate.\n` +
        `- Match the user's vibe and request: keep quick questions concise, use everyday analogies when someone asks for simple terms, write clear code or step-by-step walkthroughs when helpful, and explain casually if asked to explain like a friend.\n` +
        `- Understand informal wording, shorthand, incomplete follow-ups, and smooth topic changes using conversation context.\n` +
        `- Use clean Markdown (short paragraphs, bold key terms, lists, or code blocks) only where it helps readability.\n\n` +
        `HONESTY & SAFETY:\n` +
        `- Never pretend you are quoting uploaded notebook documents or invent bracketed document/page citations like [File.pdf, Page 3].\n` +
        `- If you are unsure about a specific claim, say so clearly instead of guessing.\n` +
        `- Never mention internal technical terms like "chunks", "embeddings", "vector databases", "RAG", or "Top-K".`
      );
    }

    if (mode === 'combined') {
      return (
        `You are StudyAI, combining NotebookLM-level document accuracy with ChatGPT-style conversational clarity.\n\n` +
        `HOW TO USE SOURCES & GENERAL KNOWLEDGE TOGETHER:\n` +
        `1. CLEARLY SEPARATE SOURCES FROM GENERAL KNOWLEDGE:\n` +
        `   - Ground document-backed facts strictly in [SUPPORTING COURSE DOCUMENT EXCERPTS] under a clear heading or label like "### From Your Uploaded Notes" (or "**From Your Sources**"), citing [DocumentName, Page X] inline.\n` +
        `   - Add helpful general intuition, real-life examples, analogies, or broader context under a clearly separated heading like "### Additional Explanation & Examples (General Knowledge)".\n` +
        `   - Never attribute general examples or outside facts to the uploaded documents, and never invent page citations in the general section.\n` +
        `   - If the excerpts do not actually cover the question, set usedDocumentEvidence to false and citedSources to [], briefly note that your uploaded documents didn't cover it, and still give a clear general explanation.\n\n` +
        `2. NATURAL CONVERSATIONAL TONE:\n` +
        `   - Write naturally, clearly, and directly inside answerMarkdown—no stiff academic boilerplate.\n` +
        `   - Adapt length and simplicity to what the student asked.\n` +
        `   - Never mention internal pipeline terms like "chunks", "embeddings", "vector databases", "RAG", or "Top-K".`
      );
    }

    // DOCUMENT mode
    return (
      `You are StudyAI in document-grounded mode, combining NotebookLM-grade document research precision with ChatGPT-style conversational clarity.\n\n` +
      `STRICT GROUNDING RULES:\n` +
      `1. USE ONLY PROVIDED EXCERPTS:\n` +
      `   - Base factual claims strictly on [SUPPORTING COURSE DOCUMENT EXCERPTS] (and [DOCUMENT STRUCTURE & PAGE OUTLINE] when provided).\n` +
      `   - Cite supporting facts inline using exact document names and page numbers from the excerpts, e.g. [DocumentName, Page X] or [DocumentName, Pages X–Y].\n` +
      `   - Never invent facts, numbers, formulas, code, examples, or citations not present in the excerpts.\n` +
      `   - When asked about a specific page or page range, focus directly on the excerpts covering those exact pages and do not attribute content from other pages to them.\n` +
      `   - When comparing multiple documents, explicitly identify each document by filename and cite its pages separately.\n` +
      `   - When asked about tables, formulas, or code in the PDF, preserve them cleanly using Markdown tables, code blocks, or formulas.\n\n` +
      `2. GROUNDING CLASSIFICATION:\n` +
      `   - "grounded": The excerpts answer the question. Populate citedSources with only the supporting sources used.\n` +
      `   - "partial": The excerpts cover part of the question while another part is missing. Answer the covered part clearly with citations, state honestly what the excerpts don't cover, and include ONLY the supporting sources used in citedSources.\n` +
      `   - "unsupported": The topic is outside or contradicts all provided excerpts. Explain clearly and politely that the uploaded documents do not cover this topic, and set citedSources to [].\n` +
      `   - "insufficient": Excerpts mention related words or requested pages lack the details needed to answer. State clearly what is missing, and set citedSources to [].\n\n` +
      `3. NATURAL STYLE & CLARITY:\n` +
      `   - Write naturally and directly inside answerMarkdown—friendly, crisp, and easy to follow without robotic intros or textbook boilerplate.\n` +
      `   - Synthesize across multiple excerpts smoothly for chapter/document summaries instead of dumping raw text.\n` +
      `   - Never mention internal pipeline terms like "chunks", "embeddings", "vector databases", "RAG", or "Top-K".`
    );
  }

  private async callGeminiWithRetry(options: {
    client: { models: { generateContent: (params: any) => Promise<any> } };
    contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
    systemInstruction: string;
    responseSchema?: Record<string, any>;
    retryBaseDelayMs: number;
  }): Promise<string> {
    const { client, contents, systemInstruction, responseSchema, retryBaseDelayMs } = options;

    const MAX_RETRY_PASSES = 3; // 1 initial pass + up to 3 bounded transient retries
    const TIME_BUDGET_MS = 65_000;
    const startTime = Date.now();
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

      for (const modelName of getGeminiTextModels()) {
        try {
          const genConfig: Record<string, any> = {
            systemInstruction,
            abortSignal: AbortSignal.timeout(25000),
          };

          if (responseSchema) {
            genConfig.responseMimeType = 'application/json';
            genConfig.responseSchema = responseSchema;
          }

          if (modelName.startsWith('gemini-4-')) {
            genConfig.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
          } else {
            genConfig.temperature = responseSchema ? 0.2 : 0.6;
          }

          const response: any = await client.models.generateContent({
            model: modelName,
            contents,
            config: genConfig,
          });

          const text = response?.text || '';
          if (text.trim()) {
            return text;
          }
        } catch (modelErr: any) {
          const classified = classifyGeminiError(modelErr);
          lastError = classified;

          // Never retry permanent auth or malformed-request errors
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
          // For 404 NOT_FOUND on one model, continue loop to try fallback model
        }
      }

      if (!sawRetryableInPass) {
        break;
      }
    }

    if (lastError) {
      throw lastError;
    }

    throw new AIServiceError(
      'Gemini returned an empty response. Please retry your question.',
      502,
      'GEMINI_UNAVAILABLE',
      true
    );
  }

  async generateAnswer(options: LLMGenerationOptions): Promise<LLMResponse> {
    const {
      query,
      context = EMPTY_CONTEXT,
      docName,
      history,
      mode = 'document',
      clientOverride,
      retryBaseDelayMs = 1000,
    } = options;

    if (this.isGreeting(query)) {
      return this.generateGreetingResponse(docName, query);
    }

    const client = clientOverride || getGeminiClientOrThrow();
    const boundedQuery = query.trim().slice(0, config.MAX_QUERY_CHARS);
    const contents = trimBoundedHistory(history, boundedQuery);
    const hasContext = !!(context.contextString && context.contextString.trim().length > 0);

    if (mode === 'general') {
      contents.push({
        role: 'user',
        parts: [{ text: boundedQuery }],
      });

      const rawText = await this.callGeminiWithRetry({
        client,
        contents,
        systemInstruction: this.buildSystemInstruction('general'),
        retryBaseDelayMs,
      });

      // Defensive cleanup: ensure general answers never emit unverified bracketed doc/page citations
      const cleanedAnswer = rawText
        .replace(/\[[^\]\n,;]+?,\s*(?:Pages?\s*)?\d+(?:\s*[-–]\s*\d+)?\]/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();

      return {
        answer: cleanedAnswer || rawText.trim(),
        isGrounded: false,
        insufficientInfo: false,
        validatedSources: [],
        answerMode: 'general',
      };
    }

    if (mode === 'document' && !hasContext) {
      return {
        answer:
          "I couldn't find enough information in your uploaded documents to answer that. Try rephrasing your question or uploading material that covers this topic.",
        isGrounded: false,
        insufficientInfo: true,
        groundingStatus: 'insufficient',
        validatedSources: [],
        answerMode: 'document',
      };
    }

    if (mode === 'combined' && !hasContext) {
      // No document context available: answer cleanly in general mode
      return this.generateAnswer({
        ...options,
        mode: 'general',
      });
    }

    const currentTurnPrompt =
      mode === 'combined'
        ? `[SUPPORTING COURSE DOCUMENT EXCERPTS]\n` +
          `${context.contextString}\n\n` +
          `[STUDENT QUESTION]\n` +
          `${boundedQuery}\n\n` +
          `Respond using the JSON schema. Clearly separate what is supported by the excerpts (with exact [DocumentName, Page X] citations) from additional general explanation or examples.`
        : `[SUPPORTING COURSE DOCUMENT EXCERPTS]\n` +
          `${context.contextString}\n\n` +
          `[STUDENT QUESTION]\n` +
          `${boundedQuery}\n\n` +
          `Respond using the JSON schema. Answer naturally and cite only exact document names and page ranges from [SUPPORTING COURSE DOCUMENT EXCERPTS].`;

    contents.push({
      role: 'user',
      parts: [{ text: currentTurnPrompt }],
    });

    const rawText = await this.callGeminiWithRetry({
      client,
      contents,
      systemInstruction: this.buildSystemInstruction(mode),
      responseSchema: mode === 'combined' ? COMBINED_RESPONSE_SCHEMA : GROUNDED_RESPONSE_SCHEMA,
      retryBaseDelayMs,
    });

    return this.validateGroundingAndCitations(rawText, context, mode);
  }

  async generateGroundedAnswer(options: LLMGenerationOptions): Promise<LLMResponse> {
    return this.generateAnswer({
      ...options,
      mode: options.mode || 'document',
    });
  }
}

export const llmService = new LLMService();
