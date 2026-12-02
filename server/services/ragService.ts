import { config } from '../config';
import { db, isValidEntityId } from '../db/database';
import { AnswerMode, AnswerScope, DocumentRecord, RAGAnswerResponse } from '../db/models';
import { retriever } from './retriever';
import { contextBuilder } from './contextBuilder';
import { tokenizeAcademicText, stripQueryMetaFraming } from './embeddingService';
import { llmService, ChatHistoryMessage } from './llmService';

export interface RAGQueryParams {
  query: string;
  userId: string;
  notebookId: string;
  documentId?: string;
  history?: ChatHistoryMessage[];
  scope?: AnswerScope;
}

export interface ContextualQueryResolution {
  retrievalQuery: string;
  wasRewritten: boolean;
  strategy: 'standalone' | 'ordinal_ref' | 'previous_comparison' | 'anaphoric_followup';
}

export interface QueryIntentAnalysis {
  explicitDocumentIntent: boolean;
  explicitCombinedIntent: boolean;
  wantsGeneralEnrichment: boolean;
}

const ORDINAL_MAP: Array<{ pattern: RegExp; index: number }> = [
  { pattern: /\b(?:first|1st)\b/i, index: 0 },
  { pattern: /\b(?:second|2nd)\b/i, index: 1 },
  { pattern: /\b(?:third|3rd)\b/i, index: 2 },
  { pattern: /\b(?:fourth|4th)\b/i, index: 3 },
  { pattern: /\b(?:fifth|5th)\b/i, index: 4 },
  { pattern: /\b(?:last|final)\b/i, index: -1 },
];

const STRONG_FOLLOWUP_ANAPHOR_RE =
  /\bthis\s+(?:concept|topic|method|algorithm|process|law|formula|principle|approach|technique|point|one|step|theorem|rule|model)\b|\b(?:the\s+above|the\s+same|the\s+former|the\s+latter|former|latter)\b|\b(?:these|those)\s+(?:concepts|topics|points|steps|rules|advantages|disadvantages|methods|examples|properties|types)\b/i;

const SOFT_PRONOUN_RE =
  /\b(it|its|itself|they|them|their|theirs|those|these|that)\b/i;

const ELLIPTICAL_STARTER_RE =
  /^(?:and\s+)?(?:why\b|how\s+so\b|what\s+about\s+(?:that|it|this|the\s+next)\b|how\s+about\s+(?:that|it|this)\b|(?:can\s+you\s+|could\s+you\s+|please\s+)?(?:give|show|share|provide)\s+(?:me\s+)?(?:an?\s+|some\s+|another\s+|one\s+more\s+)?(?:[\w-]+\s+){0,3}examples?\b|(?:another|more)\s+(?:example|examples|details?)\b|example\b|more\s+details?\b|elaborate\b|clarify\b|explain\s+(?:more|again)\b|tell\s+me\s+more\b|(?:make|keep)\s+(?:it|that|this)\s+(?:simpler|clearer|shorter|easier)(?:\s+to\s+understand)?\b|(?:explain|simplify|summarize|expand)\s+(?:that|this|it)\b|what\s+are\s+(?:the\s+|its\s+)?(?:advantages|disadvantages|benefits|drawbacks|pros|cons|uses|applications|steps|types|properties|examples)\b|compare\s+(?:it|that|this|them|those)\b)/i;

const PREVIOUS_CONCEPT_RE =
  /\b(?:previous|earlier|prior|first)\s+(?:concept|topic|one|method|idea|subject)\b|\bcompare\s+(?:it|that|this|them)\s+with\b/i;

const TOPIC_SHIFT_CUE_RE =
  /\b(?:new\s+topic|change\s+(?:the\s+)?topic|different\s+(?:question|topic)|unrelated\s+question|moving\s+on|switching\s+to|by\s+the\s+way)\b/i;

const META_ONLY_FOLLOWUP_TOKENS = new Set([
  'example', 'examples', 'another', 'real', 'life', 'real-life', 'everyday', 'simple', 'simpler', 'clearer', 'easier', 'words',
  'advantage', 'advantages', 'disadvantage', 'disadvantages', 'benefit', 'benefits',
  'drawback', 'drawbacks', 'pro', 'pros', 'con', 'cons', 'use', 'uses',
  'application', 'applications', 'detail', 'details', 'step', 'steps',
  'summary', 'summarize', 'elaborate', 'clarify', 'difference', 'differences',
  'important', 'importance', 'again', 'make', 'keep', 'understand',
  'page', 'pages', 'pdf', 'pdfs', 'doc', 'docs', 'document', 'documents', 'notes', 'note',
  'say', 'says', 'said', 'other', 'explanation', 'explanations', 'covered', 'discussed', 'mentioned',
]);

const FOLLOWUP_PAGE_ORIGIN_RE =
  /\b(?:(?:which|what)\s+pages?\s+(?:is|are|was|were)\s+(?:this|that|it|they|those|these)\s+(?:on|from|discussed|mentioned|covered)|where\s+(?:is|are|was|were)\s+(?:this|that|it)\s+(?:from|located))\b/i;

const EXPLICIT_DOCUMENT_INTENT_RE =
  /\b(?:(?:this|the|my|our|these|those|uploaded|attached|provided|indexed|course|both|two|other)\s+(?:pdf|pdfs|document|documents|doc|docs|file|files|notes?|book|textbook|chapter|slides?|handout|material|materials|paper|source|sources)|(?:in|from|on|within|according\s+to|based\s+on|check|search|cite|quote|reference)\s+(?:the\s+|my\s+|this\s+|these\s+|our\s+|your\s+|other\s+)?(?:pdf|pdfs|document|documents|doc|docs|file|files|notes?|book|textbook|slides?|chapter|section|source|sources)|(?:what|where)\s+does\s+(?:the|this|my)\s+(?:pdf|doc|document|book|notes?|file|source)|(?:pages?|pp\.?|pg\.?)\s*(?:no\.?|number|#)?\s*\d+|(?:that|this|same)\s+page)\b/i;

const PDF_PAGE_RANGE_RE =
  /\b(?:from\s+)?(?:pages?|pp\.?|pg\.?)\s*(?:no\.?|number|#)?\s*(\d{1,4})\s*(?:to|through|thru|[-–—])\s*(?:pages?\s*)?(\d{1,4})\b/i;

const PDF_SINGLE_PAGE_RE =
  /\b(?:pages?|pp\.?|pg\.?)\s*(?:no\.?|number|#)?\s*(\d{1,4})\b/i;

const PDF_SECTION_INTENT_RE =
  /\b((?:chapter|unit|module|part|lesson|appendix|section)\s*(?:[-–—:\.]\s*)?(?:\d+(?:\.\d+)*|[IVXLCDM]+)|(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|\d+(?:st|nd|rd|th))\s+schedule|preamble)\b/i;

const PDF_OVERVIEW_INTENT_RE =
  /\b(?:main\s+(?:topics?|themes?|concepts?|points?|chapters?|sections?|parts?)|overview\s+of|summarize\s+(?:this|the|my|uploaded)\s+(?:pdf|doc|document|notes?|book|file|material)|what\s+(?:is|are)\s+(?:this|the)\s+(?:pdf|document|book|file|notes?)\s+(?:about|covering)|table\s+of\s+contents|structure\s+of\s+(?:this|the)\s+(?:pdf|document|book)|topics?\s+(?:covered|discussed|in)\s+(?:this|the)\s+(?:pdf|document|book|notes?))\b/i;

const MULTI_PDF_COMPARISON_RE =
  /\b(?:compare|comparison|contrast|differ(?:ence|s|ences)?(?:\s+between)?|similarities\s+between|both\s+(?:pdfs?|documents?|docs?|files?|notes?|sources?)|two\s+(?:pdfs?|documents?|docs?|files?)|these\s+(?:pdfs?|documents?|docs?|files?)|across\s+(?:the\s+|all\s+)?(?:pdfs?|documents?|docs?|sources?))\b/i;

const WANTS_GENERAL_ENRICHMENT_RE =
  /\b(?:real[- ]?life\s+examples?|everyday\s+examples?|practical\s+examples?|another\s+(?:real[- ]?life\s+|everyday\s+|practical\s+|simple\s+)?examples?|in\s+simpler?\s+words|in\s+plain\s+english|(?:make|keep)\s+(?:it|that|this)\s+(?:simpler|easier\s+to\s+understand)|analog(?:y|ies)|metaphor|like\s+(?:i'?m|a)\s+(?:friend|five|5|beginner|kid)|teach\s+me|intuitively|intuitive\s+explanation|(?:give|show|provide)\s+(?:me\s+)?(?:an?\s+|some\s+|another\s+|one\s+more\s+)?(?:[\w-]+\s+){0,3}examples?|code\s+example|coding\s+example|real[- ]?world\s+(?:example|use|application)|beyond\s+the\s+(?:notes|pdf|document|book)|general\s+knowledge|additional\s+(?:explanation|context|knowledge|examples?))\b/i;

const EXPLICIT_COMBINED_CUE_RE =
  /\b(?:additional\s+(?:explanation|context|knowledge|examples?)|general\s+knowledge|beyond\s+the\s+(?:notes|pdf|document)|with\s+(?:both\s+)?(?:my\s+|the\s+)?(?:notes|pdf|document|sources)\s+and\s+(?:general|real|examples?)|from\s+(?:the\s+|my\s+)?(?:notes|pdf|document)\s+and\s+(?:also|add|give|explain))\b/i;

function hasUnresolvedExternalPronoun(cleanQuery: string, standaloneDomainTokens: string[]): boolean {
  if (STRONG_FOLLOWUP_ANAPHOR_RE.test(cleanQuery)) {
    return true;
  }

  const pronounMatch = SOFT_PRONOUN_RE.exec(cleanQuery);
  if (!pronounMatch || pronounMatch.index === undefined) {
    return false;
  }

  const prefix = cleanQuery.slice(0, pronounMatch.index);
  const prefixTokens = tokenizeAcademicText(prefix);

  // Pronoun appears before any domain noun/topic in the question -> external anaphor
  if (prefixTokens.length === 0) {
    return true;
  }

  // Minimal vague question with only one meta/domain token before the pronoun
  if (prefixTokens.length <= 1 && standaloneDomainTokens.length <= 2) {
    return true;
  }

  // Demonstrative preposition phrase in short follow-ups ("What comes after that?", "Compare with those")
  const matchedWord = pronounMatch[1].toLowerCase();
  if (
    (matchedWord === 'that' || matchedWord === 'those' || matchedWord === 'these') &&
    /\b(?:of|after|before|beyond|with|from|like|about)\s*$/i.test(prefix) &&
    standaloneDomainTokens.length <= 3
  ) {
    return true;
  }

  return false;
}

function stripCitationsAndMarkdown(text: string): string {
  return (text || '')
    .replace(/\[[^\]\n]+?,\s*Pages?\s*\d+(?:\s*[-–]\s*\d+)?\]/gi, ' ')
    .replace(/[`*_#>-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractListItemsFromAssistant(assistantText: string): string[] {
  const lines = (assistantText || '').split('\n');
  const items: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const numbered = trimmed.match(/^(?:\d+[.)]\s+|#{1,4}\s+)(.+)$/);
    const bulleted = trimmed.match(/^[-*•]\s+(.+)$/);
    const matchText = numbered?.[1] || bulleted?.[1];
    if (matchText) {
      const cleaned = stripCitationsAndMarkdown(matchText);
      if (cleaned.length >= 3) {
        items.push(cleaned);
      }
    }
  }

  if (items.length === 0) {
    const boldRegex = /\*\*([^*\n]{3,80})\*\*/g;
    let m: RegExpExecArray | null;
    while ((m = boldRegex.exec(assistantText || '')) !== null) {
      const cleaned = stripCitationsAndMarkdown(m[1]);
      if (cleaned.length >= 3) {
        items.push(cleaned);
      }
    }
  }

  return items;
}

function extractTopicKeywords(text: string, maxTokens: number = 10): string[] {
  const cleaned = stripQueryMetaFraming(stripCitationsAndMarkdown(text));
  const tokens = tokenizeAcademicText(cleaned);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const t of tokens) {
    if (META_ONLY_FOLLOWUP_TOKENS.has(t)) continue;
    if (!seen.has(t)) {
      seen.add(t);
      result.push(t);
      if (result.length >= maxTokens) break;
    }
  }
  return result;
}

function extractAssistantAnchorTerms(assistantText: string, maxTokens: number = 10): string[] {
  if (!assistantText) return [];
  const boldTerms: string[] = [];
  const boldRegex = /\*\*([^*\n]{2,70})\*\*/g;
  let m: RegExpExecArray | null;
  while ((m = boldRegex.exec(assistantText)) !== null) {
    boldTerms.push(m[1]);
    if (boldTerms.length >= 5) break;
  }

  const prioritizedSource =
    boldTerms.length > 0
      ? `${boldTerms.join(' ')} ${assistantText.slice(0, 320)}`
      : assistantText.slice(0, 320);

  return extractTopicKeywords(prioritizedSource, maxTokens);
}

/**
 * Zero-API-cost heuristic follow-up query resolver.
 * Resolves elliptical/anaphoric follow-ups (e.g. "Give me a real-life example", "Why?")
 * while leaving self-contained topic-change questions untouched.
 */
export function resolveContextualRetrievalQuery(
  query: string,
  history?: ChatHistoryMessage[]
): ContextualQueryResolution {
  const cleanQuery = (query || '').trim().slice(0, config.MAX_QUERY_CHARS);
  if (!cleanQuery || !history || history.length === 0) {
    return { retrievalQuery: cleanQuery, wasRewritten: false, strategy: 'standalone' };
  }

  const valid = history.filter(
    (m) => m && typeof m.content === 'string' && m.content.trim().length > 0
  );

  // Deduplicate if caller appended the current user message at the end of history
  const normalizedCurrent = cleanQuery.toLowerCase();
  const deduped =
    valid.length > 0 &&
    valid[valid.length - 1].role === 'user' &&
    valid[valid.length - 1].content.trim().toLowerCase() === normalizedCurrent
      ? valid.slice(0, -1)
      : valid;

  const recent = deduped.slice(-config.MAX_CHAT_HISTORY_TURNS);
  if (recent.length === 0) {
    return { retrievalQuery: cleanQuery, wasRewritten: false, strategy: 'standalone' };
  }

  const queryWords = cleanQuery.split(/\s+/).filter(Boolean);
  const standaloneDomainTokens = tokenizeAcademicText(cleanQuery);
  const nonMetaTokens = standaloneDomainTokens.filter(
    (t) => !META_ONLY_FOLLOWUP_TOKENS.has(t)
  );

  const ordinalTarget = ORDINAL_MAP.find(
    (o) =>
      new RegExp(
        `${o.pattern.source}\\s*(?:point|item|step|one|concept|type|level|stage|advantage|disadvantage|example|rule|method|part)?`,
        'i'
      ).test(cleanQuery) &&
      (/\b(?:point|item|step|one|concept|type|level|stage|part|former|latter)\b/i.test(cleanQuery) ||
        /\b(?:first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\b/i.test(cleanQuery))
  );

  const hasPronounRef = hasUnresolvedExternalPronoun(cleanQuery, standaloneDomainTokens);
  const hasEllipticalStarter =
    ELLIPTICAL_STARTER_RE.test(cleanQuery) || FOLLOWUP_PAGE_ORIGIN_RE.test(cleanQuery);
  const hasPrevConceptRef =
    PREVIOUS_CONCEPT_RE.test(cleanQuery) && !MULTI_PDF_COMPARISON_RE.test(cleanQuery);
  const hasExplicitTopicShift = TOPIC_SHIFT_CUE_RE.test(cleanQuery) && nonMetaTokens.length >= 1;

  // Treat short queries as vague follow-ups ONLY when they lack an independent topic noun
  const isShortVague =
    !hasExplicitTopicShift &&
    queryWords.length <= 4 &&
    nonMetaTokens.length === 0;

  if (hasExplicitTopicShift && !hasPronounRef && !ordinalTarget && !hasPrevConceptRef) {
    return { retrievalQuery: cleanQuery, wasRewritten: false, strategy: 'standalone' };
  }

  const isFollowUp =
    Boolean(ordinalTarget) ||
    hasPronounRef ||
    hasEllipticalStarter ||
    hasPrevConceptRef ||
    isShortVague;

  if (!isFollowUp) {
    return { retrievalQuery: cleanQuery, wasRewritten: false, strategy: 'standalone' };
  }

  const userTurns = recent.filter((m) => m.role === 'user');
  const assistantTurns = recent.filter((m) => m.role === 'assistant');

  const lastUser = userTurns.length > 0 ? userTurns[userTurns.length - 1] : undefined;
  const prevUser = userTurns.length > 1 ? userTurns[userTurns.length - 2] : undefined;
  const lastAssistant =
    assistantTurns.length > 0 ? assistantTurns[assistantTurns.length - 1] : undefined;

  // 1. Ordinal reference resolution using assistant's structured points
  if (ordinalTarget && lastAssistant) {
    const items = extractListItemsFromAssistant(lastAssistant.content);
    if (items.length > 0) {
      const targetIdx =
        ordinalTarget.index === -1
          ? items.length - 1
          : Math.min(ordinalTarget.index, items.length - 1);
      const selectedItem = items[targetIdx];
      const itemTerms = extractTopicKeywords(selectedItem, 12);
      const userTopicTerms = lastUser ? extractTopicKeywords(lastUser.content, 6) : [];
      const merged = Array.from(new Set([...userTopicTerms, ...itemTerms, ...standaloneDomainTokens]));
      const resolved = `${cleanQuery} ${merged.join(' ')}`.trim().slice(0, config.MAX_QUERY_CHARS);
      return { retrievalQuery: resolved, wasRewritten: true, strategy: 'ordinal_ref' };
    }
  }

  // 2. Comparison with a previous concept ("Compare that with the previous concept")
  if (hasPrevConceptRef) {
    const currentTerms = [
      ...(lastUser ? extractTopicKeywords(lastUser.content, 6) : []),
      ...(lastAssistant ? extractAssistantAnchorTerms(lastAssistant.content, 6) : []),
    ];
    const previousTerms = prevUser
      ? extractTopicKeywords(prevUser.content, 6)
      : assistantTurns.length > 1
      ? extractAssistantAnchorTerms(assistantTurns[assistantTurns.length - 2].content, 6)
      : [];

    const merged = Array.from(
      new Set([...currentTerms, ...previousTerms, ...standaloneDomainTokens])
    ).slice(0, 22);
    if (merged.length > 0) {
      const resolved = `${cleanQuery} ${merged.join(' ')}`.trim().slice(0, config.MAX_QUERY_CHARS);
      return { retrievalQuery: resolved, wasRewritten: true, strategy: 'previous_comparison' };
    }
  }

  // 3. General pronoun / elliptical follow-up using recent user & assistant turns
  // Walk back up to 3 user turns so multi-hop meta follow-ups ("Explain in simpler words" -> "Which page is this from?") retain the core subject.
  const recentUserTerms: string[] = [];
  for (let i = userTurns.length - 1; i >= Math.max(0, userTurns.length - 3); i--) {
    const terms = extractTopicKeywords(userTurns[i].content, 6);
    for (const t of terms) {
      if (!recentUserTerms.includes(t)) {
        recentUserTerms.push(t);
      }
    }
    if (recentUserTerms.length >= 8) break;
  }

  const skipProseAnalogyNoise =
    (FOLLOWUP_PAGE_ORIGIN_RE.test(cleanQuery) || MULTI_PDF_COMPARISON_RE.test(cleanQuery)) &&
    recentUserTerms.length >= 1;

  const lastAssistantTerms =
    !skipProseAnalogyNoise && lastAssistant
      ? extractAssistantAnchorTerms(lastAssistant.content, 8)
      : [];

  const anchorTerms = Array.from(new Set([...recentUserTerms, ...lastAssistantTerms])).slice(0, 14);
  if (anchorTerms.length === 0) {
    return { retrievalQuery: cleanQuery, wasRewritten: false, strategy: 'standalone' };
  }

  const resolved = `${anchorTerms.join(' ')} ${cleanQuery}`.trim().slice(0, config.MAX_QUERY_CHARS);
  return {
    retrievalQuery: resolved,
    wasRewritten: true,
    strategy: 'anaphoric_followup',
  };
}

function findMentionedDocuments(query: string, notebookDocs: DocumentRecord[]): DocumentRecord[] {
  const lower = (query || '').toLowerCase();
  const matched: DocumentRecord[] = [];
  for (const doc of notebookDocs) {
    const full = (doc.originalFileName || '').trim().toLowerCase();
    const stem = full
      .replace(/\.[a-z0-9]{1,6}$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim();
    if ((full.length >= 4 && lower.includes(full)) || (stem.length >= 4 && lower.includes(stem))) {
      matched.push(doc);
    }
  }
  return matched;
}

export function analyzeQueryIntent(
  query: string,
  notebookDocs: DocumentRecord[],
  documentId?: string
): QueryIntentAnalysis {
  const trimmed = (query || '').trim();
  const mentionedDocs = findMentionedDocuments(trimmed, notebookDocs);

  const explicitDocumentIntent =
    Boolean(documentId) ||
    mentionedDocs.length > 0 ||
    EXPLICIT_DOCUMENT_INTENT_RE.test(trimmed) ||
    FOLLOWUP_PAGE_ORIGIN_RE.test(trimmed) ||
    PDF_OVERVIEW_INTENT_RE.test(trimmed) ||
    MULTI_PDF_COMPARISON_RE.test(trimmed) ||
    (notebookDocs.length > 0 && PDF_SECTION_INTENT_RE.test(trimmed));

  const wantsGeneralEnrichment = WANTS_GENERAL_ENRICHMENT_RE.test(trimmed);
  const explicitCombinedIntent =
    EXPLICIT_COMBINED_CUE_RE.test(trimmed) ||
    (explicitDocumentIntent && wantsGeneralEnrichment);

  return {
    explicitDocumentIntent,
    explicitCombinedIntent,
    wantsGeneralEnrichment,
  };
}

interface ParsedPageRequest {
  pageStart: number;
  pageEnd: number;
}

function parsePageRequest(
  query: string,
  history?: ChatHistoryMessage[]
): ParsedPageRequest | null {
  const rangeMatch = PDF_PAGE_RANGE_RE.exec(query);
  if (rangeMatch) {
    const p1 = parseInt(rangeMatch[1], 10);
    const p2 = parseInt(rangeMatch[2], 10);
    if (!Number.isNaN(p1) && !Number.isNaN(p2) && p1 >= 1 && p2 >= 1) {
      return {
        pageStart: Math.min(p1, p2),
        pageEnd: Math.max(p1, p2),
      };
    }
  }

  const singleMatch = PDF_SINGLE_PAGE_RE.exec(query);
  if (singleMatch) {
    const p = parseInt(singleMatch[1], 10);
    if (!Number.isNaN(p) && p >= 1) {
      return { pageStart: p, pageEnd: p };
    }
  }

  if (/\b(?:that|this|same)\s+page\b/i.test(query) && history && history.length > 0) {
    const assistantTurns = history.filter((m) => m && m.role === 'assistant' && m.content);
    const lastAssistant = assistantTurns[assistantTurns.length - 1];
    if (lastAssistant) {
      const citeMatch = lastAssistant.content.match(
        /\[[^\]\n,;]+?,\s*(?:Pages?\s*|pp?\.\s*)?(\d+)(?:\s*[-–]\s*(\d+))?\]/i
      );
      if (citeMatch) {
        const p1 = parseInt(citeMatch[1], 10);
        const p2 = citeMatch[2] ? parseInt(citeMatch[2], 10) : p1;
        if (!Number.isNaN(p1) && p1 >= 1) {
          return { pageStart: p1, pageEnd: Math.max(p1, p2) };
        }
      }
    }
  }

  return null;
}

function sampleChunksEvenly<T>(items: T[], maxCount: number): T[] {
  if (items.length <= maxCount) return items;
  if (maxCount <= 2) return [items[0], items[items.length - 1]].slice(0, maxCount);
  const selected: T[] = [];
  const step = (items.length - 1) / (maxCount - 1);
  const usedIndices = new Set<number>();
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.min(items.length - 1, Math.round(i * step));
    if (!usedIndices.has(idx)) {
      usedIndices.add(idx);
      selected.push(items[idx]);
    }
  }
  return selected;
}

function stripEnrichmentMetaForRetrieval(text: string): string {
  const cleaned = (text || '')
    .replace(
      /\b(?:and\s+)?(?:give|show|provide|add)\s+(?:me\s+)?(?:an?\s+|some\s+|another\s+|one\s+more\s+)?(?:(?:real[- ]?life|everyday|practical|simple|quick|general|real[- ]?world)\s+)*examples?\b/gi,
      ' '
    )
    .replace(
      /\b(?:using|with|from|add)\s+(?:my\s+|your\s+)?(?:additional\s+|outside\s+)?general\s+(?:knowledge|context|explanation)\b/gi,
      ' '
    )
    .replace(
      /\b(?:in\s+simpler?\s+words|in\s+plain\s+english|(?:make|keep)\s+(?:it|that|this)\s+(?:simpler|clearer|shorter|easier)(?:\s+to\s+understand)?|explain\s+(?:that|this|it)\s+again|like\s+(?:i'?m|a)\s+(?:friend|five|5|beginner|kid)(?:\s+teaching\s+me)?|intuitively)\b/gi,
      ' '
    )
    .replace(/\bbeyond\s+the\s+(?:notes|pdf|pdfs|document|documents|book)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return tokenizeAcademicText(cleaned).length >= 1 ? cleaned : text;
}

function wasPreviousTurnDocumentGrounded(
  history: ChatHistoryMessage[] | undefined,
  notebookDocs: DocumentRecord[]
): boolean {
  if (!history || history.length === 0 || notebookDocs.length === 0) return false;
  const assistantTurns = history.filter(
    (m) => m && m.role === 'assistant' && typeof m.content === 'string' && m.content.trim().length > 0
  );
  if (assistantTurns.length === 0) return false;

  const recentAssistant = assistantTurns.slice(-2);
  const docNames = notebookDocs
    .map((d) => (d.originalFileName || '').trim().toLowerCase())
    .filter((n) => n.length >= 3);

  for (const turn of recentAssistant) {
    const lower = turn.content.toLowerCase();
    const hasCitationBracket = /\[[^\]\n,;]+?,\s*(?:Pages?\s*|pp?\.\s*)?\d+(?:\s*[-–]\s*\d+)?\]/i.test(
      turn.content
    );
    if (hasCitationBracket && docNames.some((n) => lower.includes(n))) {
      return true;
    }
    if (lower.includes('from your uploaded notes') || lower.includes('from your sources')) {
      return true;
    }
  }
  return false;
}

export class RAGService {
  async answerQuestion(params: RAGQueryParams): Promise<RAGAnswerResponse> {
    const { query, userId, notebookId, documentId, history, scope = 'auto' } = params;

    if (!query || !query.trim()) {
      throw new Error('Question query cannot be empty.');
    }
    if (!isValidEntityId(userId)) {
      throw new Error('Authenticated userId is required.');
    }
    if (!isValidEntityId(notebookId)) {
      throw new Error('Valid notebookId is required.');
    }

    const cleanQuery = query.trim();

    if (llmService.isGreeting(cleanQuery)) {
      const greeting = llmService.generateGreetingResponse(undefined, cleanQuery);
      return {
        answer: greeting.answer,
        isGrounded: false,
        sources: [],
        retrievalScore: 0,
        documentId,
        insufficientInfo: false,
        answerMode: 'general',
      };
    }

    // Explicit GENERAL scope override skips retrieval completely
    if (scope === 'general') {
      const generalResp = await llmService.generateAnswer({
        query: cleanQuery,
        history,
        mode: 'general',
      });
      return {
        answer: generalResp.answer,
        isGrounded: false,
        sources: [],
        retrievalScore: 0,
        documentId,
        insufficientInfo: false,
        answerMode: 'general',
      };
    }

    const allNotebookDocs = await db.getAllDocuments(userId, notebookId);
    const notebookDocs = allNotebookDocs.filter(
      (d) => d.status === 'COMPLETED' && (!documentId || d.id === documentId)
    );

    let targetDocName: string | undefined;
    if (documentId) {
      const doc = await db.getDocument(documentId, userId);
      if (doc && doc.userId === userId && doc.notebookId === notebookId) {
        targetDocName = doc.originalFileName;
      }
    }

    const intent = analyzeQueryIntent(cleanQuery, notebookDocs, documentId);

    // Empty notebook handling
    if (notebookDocs.length === 0) {
      if (scope === 'sources' || intent.explicitDocumentIntent) {
        return {
          answer:
            'This notebook does not have any indexed documents yet. Upload a PDF, Word document, image, or text file first if you want answers grounded in your study materials.',
          isGrounded: false,
          sources: [],
          retrievalScore: 0,
          documentId,
          insufficientInfo: true,
          groundingStatus: 'insufficient',
          answerMode: 'document',
        };
      }

      const generalResp = await llmService.generateAnswer({
        query: cleanQuery,
        history,
        mode: 'general',
      });
      return {
        answer: generalResp.answer,
        isGrounded: false,
        sources: [],
        retrievalScore: 0,
        documentId,
        insufficientInfo: false,
        answerMode: 'general',
      };
    }

    const contextualResolution = resolveContextualRetrievalQuery(cleanQuery, history);
    const { retrievalQuery, wasRewritten } = contextualResolution;
    const focusedRetrievalQuery = stripEnrichmentMetaForRetrieval(retrievalQuery);
    const previousDocGrounded =
      wasRewritten && wasPreviousTurnDocumentGrounded(history, notebookDocs);

    const mentionedDocs = findMentionedDocuments(cleanQuery, notebookDocs);
    const scopedDocId =
      documentId || (mentionedDocs.length === 1 ? mentionedDocs[0].id : undefined);
    const activeTargetDocs = scopedDocId
      ? notebookDocs.filter((d) => d.id === scopedDocId)
      : mentionedDocs.length >= 2
      ? mentionedDocs
      : notebookDocs;

    const pageRequest = parsePageRequest(cleanQuery, history);
    const sectionMatch = PDF_SECTION_INTENT_RE.exec(cleanQuery);
    const isOverviewQuery = PDF_OVERVIEW_INTENT_RE.test(cleanQuery);
    const isMultiPdfCompare =
      notebookDocs.length >= 2 &&
      (MULTI_PDF_COMPARISON_RE.test(cleanQuery) || mentionedDocs.length >= 2);

    let retrievedChunks: Awaited<ReturnType<typeof retriever.retrieveRelevantChunks>> = [];
    let documentOutlineText: string | undefined;

    // 1. Deterministic Page / Page-Range Lookup (bypasses lexical blind spot for bare numbers)
    if (pageRequest) {
      const maxTotalPages = activeTargetDocs.reduce(
        (maxP, d) => Math.max(maxP, d.totalPages || 1),
        1
      );
      if (pageRequest.pageStart > maxTotalPages) {
        const docListLabel = activeTargetDocs
          .map((d) => `"${d.originalFileName}" (${d.totalPages} pages)`)
          .join(', ');
        return {
          answer: `I couldn't find Page ${pageRequest.pageStart} because ${docListLabel} only goes up to Page ${maxTotalPages}. Ask about any page from 1 to ${maxTotalPages} and I'll walk through it for you.`,
          isGrounded: false,
          sources: [],
          retrievalScore: 0,
          documentId: scopedDocId,
          insufficientInfo: true,
          groundingStatus: 'insufficient',
          answerMode: 'document',
        };
      }

      const clampedEnd = Math.min(pageRequest.pageEnd, maxTotalPages);
      const rawPageChunks = await db.getChunksByPageRange({
        userId,
        notebookId,
        pageStart: pageRequest.pageStart,
        pageEnd: clampedEnd,
        documentId: scopedDocId,
        limit: 24,
      });

      if (rawPageChunks.length === 0) {
        const rangeLabel =
          pageRequest.pageStart === clampedEnd
            ? `Page ${pageRequest.pageStart}`
            : `Pages ${pageRequest.pageStart}–${clampedEnd}`;
        return {
          answer: `I checked your uploaded document${activeTargetDocs.length > 1 ? 's' : ''}, and no readable indexed text was found on ${rangeLabel}. That page may be blank or contain only non-text visual markings.`,
          isGrounded: false,
          sources: [],
          retrievalScore: 0,
          documentId: scopedDocId,
          insufficientInfo: true,
          groundingStatus: 'insufficient',
          answerMode: 'document',
        };
      }

      const sampledPageChunks = sampleChunksEvenly(rawPageChunks, 8);
      retrievedChunks = sampledPageChunks.map((chunk) => ({
        chunk,
        score: 1,
      }));
    } else if (isOverviewQuery) {
      // 2. Document Overview / Main Topics Lookup (Outline + Distributed Sampling)
      const [outlineRows, overviewChunks] = await Promise.all([
        db.getDocumentOutlineSummary({
          userId,
          notebookId,
          documentId: scopedDocId,
        }),
        db.getNotebookOverviewChunks({
          userId,
          notebookId,
          documentId: scopedDocId,
          maxTotalChunks: 10,
        }),
      ]);

      if (outlineRows.length > 0) {
        const outlineLines = outlineRows.slice(0, 40).map((r) => {
          const range =
            r.firstPage === r.lastPage ? `Page ${r.firstPage}` : `Pages ${r.firstPage}–${r.lastPage}`;
          const secLabel =
            r.heading && r.heading !== r.section
              ? `${r.section} — ${r.heading}`
              : r.heading || r.section;
          return `- ${r.fileName} (${r.totalPages} pages total) | ${secLabel} | ${range}`;
        });
        documentOutlineText = outlineLines.join('\n');
      }

      retrievedChunks = overviewChunks.map((chunk) => ({
        chunk,
        score: 0.92,
      }));
    } else {
      // 3. Section/Chapter Lookup + Hybrid Semantic/Lexical Retrieval (+ Multi-PDF Balancing)
      const shouldBalanceMultiDoc =
        !scopedDocId && (isMultiPdfCompare || notebookDocs.length >= 2);

      const [sectionChunks, hybridChunks] = await Promise.all([
        sectionMatch
          ? db.searchChunksBySectionOrHeading({
              userId,
              notebookId,
              sectionQuery: sectionMatch[1],
              documentId: scopedDocId,
              limit: 8,
            })
          : Promise.resolve([]),
        retriever.retrieveRelevantChunks(focusedRetrievalQuery, {
          userId,
          documentId: scopedDocId,
          notebookId,
          balanceAcrossDocuments: shouldBalanceMultiDoc,
          candidateDocumentIds: activeTargetDocs.map((d) => d.id),
          topK: isMultiPdfCompare ? 8 : undefined,
        }),
      ]);

      if (sectionChunks.length > 0) {
        const seenIds = new Set<string>();
        const merged = [];
        for (const chunk of sectionChunks) {
          if (!seenIds.has(chunk.id)) {
            seenIds.add(chunk.id);
            merged.push({ chunk, score: 0.95 });
          }
        }
        for (const res of hybridChunks) {
          if (!seenIds.has(res.chunk.id) && merged.length < 10) {
            seenIds.add(res.chunk.id);
            merged.push(res);
          }
        }
        retrievedChunks = merged;
      } else {
        retrievedChunks = hybridChunks;
      }
    }

    if (retrievedChunks.length === 0) {
      if (scope === 'sources' || (intent.explicitDocumentIntent && !intent.explicitCombinedIntent)) {
        return {
          answer:
            "I couldn't find supporting content for that in your uploaded notebook documents. Try rephrasing with key terms from the material or uploading a document that covers this topic.",
          isGrounded: false,
          sources: [],
          retrievalScore: 0,
          documentId: scopedDocId,
          insufficientInfo: true,
          groundingStatus: 'unsupported',
          answerMode: 'document',
        };
      }

      // Auto mode general fallback when question isn't covered by uploaded documents
      const generalResp = await llmService.generateAnswer({
        query: cleanQuery,
        history,
        mode: 'general',
      });

      const answerText = intent.explicitCombinedIntent
        ? `Your uploaded documents didn't contain matching coverage for this question, so here is an explanation using general knowledge:\n\n${generalResp.answer}`
        : generalResp.answer;

      return {
        answer: answerText,
        isGrounded: false,
        sources: [],
        retrievalScore: 0,
        documentId: scopedDocId,
        insufficientInfo: false,
        answerMode: intent.explicitCombinedIntent ? 'combined' : 'general',
      };
    }

    // Decide answer mode for retrieved document chunks
    let targetMode: AnswerMode = 'document';
    if (scope === 'sources') {
      targetMode = 'document';
    } else if (intent.explicitCombinedIntent) {
      targetMode = 'combined';
    } else if (intent.explicitDocumentIntent) {
      targetMode = 'document';
    } else if (intent.wantsGeneralEnrichment) {
      targetMode = 'combined';
    } else {
      targetMode = 'document';
    }

    const constructedContext = contextBuilder.buildContext(retrievedChunks, {
      query: cleanQuery,
      documentOutline: documentOutlineText,
    });

    let llmResponse = await llmService.generateAnswer({
      query: cleanQuery,
      context: constructedContext,
      docName: targetDocName,
      history,
      mode: targetMode,
    });

    // If user asked a general/non-document question in auto mode and weak lexical overlap
    // caused DOCUMENT mode to classify excerpts as unsupported/insufficient,
    // preserve combined source+general grounding for document follow-ups or answer cleanly in GENERAL mode for new general topics.
    if (
      scope === 'auto' &&
      !intent.explicitDocumentIntent &&
      targetMode === 'document' &&
      (llmResponse.insufficientInfo ||
        llmResponse.groundingStatus === 'unsupported' ||
        llmResponse.groundingStatus === 'insufficient')
    ) {
      if (previousDocGrounded) {
        llmResponse = await llmService.generateAnswer({
          query: cleanQuery,
          context: constructedContext,
          docName: targetDocName,
          history,
          mode: 'combined',
        });
      } else {
        llmResponse = await llmService.generateAnswer({
          query: cleanQuery,
          history,
          mode: 'general',
        });
      }
    }

    const effectiveMode: AnswerMode = llmResponse.answerMode || targetMode;

    if (effectiveMode === 'general') {
      return {
        answer: llmResponse.answer,
        isGrounded: false,
        sources: [],
        retrievalScore: 0,
        documentId,
        insufficientInfo: false,
        answerMode: 'general',
      };
    }

    if (effectiveMode === 'combined') {
      const validatedSources = llmResponse.validatedSources || [];
      const topScore = validatedSources.length > 0 ? validatedSources[0].score : 0;
      return {
        answer: llmResponse.answer,
        isGrounded: validatedSources.length > 0,
        sources: validatedSources,
        retrievalScore: topScore,
        documentId,
        insufficientInfo: false,
        groundingStatus: llmResponse.groundingStatus,
        answerMode: 'combined',
      };
    }

    const isInsufficient = Boolean(llmResponse.insufficientInfo) || !llmResponse.isGrounded;
    const sources = isInsufficient ? [] : llmResponse.validatedSources || [];
    const topScore = sources.length > 0 ? sources[0].score : 0;

    return {
      answer: llmResponse.answer,
      isGrounded: !isInsufficient,
      sources,
      retrievalScore: topScore,
      documentId,
      insufficientInfo: isInsufficient,
      groundingStatus: llmResponse.groundingStatus || (isInsufficient ? 'insufficient' : 'grounded'),
      answerMode: 'document',
    };
  }
}

export const ragService = new RAGService();
