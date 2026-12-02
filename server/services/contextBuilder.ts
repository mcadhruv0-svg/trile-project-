import { RetrievalResult } from '../db/models';
import { config } from '../config';
import { tokenizeAcademicText } from './embeddingService';

export interface ConstructedContext {
  contextString: string;
  sourcesList: {
    documentId: string;
    docName: string;
    pageStart: number;
    pageEnd: number;
    section: string;
    heading: string;
    snippet: string;
    score: number;
  }[];
  totalTokensEstimate: number;
}

/**
 * Selects the cleanest, highest-overlap verbatim excerpt from chunk text (~160-210 chars)
 * so source cards and DocumentPreviewModal highlight the actual supporting passage.
 */
function extractSupportingSnippet(chunkText: string, query?: string): string {
  const cleanText = (chunkText || '').replace(/\r\n/g, '\n').trim();
  if (!cleanText) return '';

  const fallbackSnippet = (): string => {
    const firstNonEmpty = cleanText
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length >= 20);
    const base = firstNonEmpty && cleanText.length > 220 ? cleanText : cleanText;
    if (base.length <= 190) return base;
    const cut = base.slice(0, 190);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > 90 ? cut.slice(0, lastSpace) : cut).trim() + '...';
  };

  if (!query || !query.trim()) {
    return fallbackSnippet();
  }

  const queryTerms = new Set(tokenizeAcademicText(query));
  if (queryTerms.size === 0) {
    return fallbackSnippet();
  }

  // Split into sentence-like segments or meaningful lines
  const segments = cleanText
    .split(/(?<=[.!?])\s+|\n{2,}|\n(?=[A-Z0-9#*•\-])/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 18);

  if (segments.length === 0) {
    return fallbackSnippet();
  }

  let bestSeg = segments[0];
  let bestScore = -1;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segTokens = tokenizeAcademicText(seg);
    if (segTokens.length === 0) continue;

    let matchCount = 0;
    const matchedUnique = new Set<string>();
    for (const tok of segTokens) {
      if (queryTerms.has(tok)) {
        matchCount++;
        matchedUnique.add(tok);
      }
    }

    if (matchedUnique.size === 0) continue;

    // Combine unique term coverage + raw match count, slightly favoring informative passages
    const lengthBonus = seg.length >= 45 && seg.length <= 240 ? 0.5 : 0;
    const score = matchedUnique.size * 3 + Math.min(matchCount, 4) * 0.4 + lengthBonus;
    if (score > bestScore) {
      bestScore = score;
      bestSeg = seg;
    }
  }

  if (bestScore <= 0) {
    return fallbackSnippet();
  }

  if (bestSeg.length <= 210) {
    return bestSeg;
  }

  const cut = bestSeg.slice(0, 210);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 100 ? cut.slice(0, lastSpace) : cut).trim() + '...';
}

export class ContextBuilder {
  buildContext(
    retrieved: RetrievalResult[],
    options?: { query?: string; documentOutline?: string }
  ): ConstructedContext {
    let accumulatedTokens = 0;
    const sourcesList: ConstructedContext['sourcesList'] = [];
    const contextBlocks: string[] = [];

    if (options?.documentOutline && options.documentOutline.trim()) {
      const outlineBlock = `[DOCUMENT STRUCTURE & PAGE OUTLINE]\n${options.documentOutline.trim()}`;
      const outlineTokens = Math.ceil(outlineBlock.length / 4);
      if (outlineTokens <= Math.floor(config.MAX_CONTEXT_TOKENS * 0.35)) {
        contextBlocks.push(outlineBlock);
        accumulatedTokens += outlineTokens;
      }
    }

    for (const item of retrieved) {
      const chunk = item.chunk;
      const sourceNumber = sourcesList.length + 1;
      const pageInfo =
        chunk.pageStart === chunk.pageEnd
          ? `Page ${chunk.pageStart}`
          : `Pages ${chunk.pageStart}–${chunk.pageEnd}`;
      const block =
        `[SOURCE ${sourceNumber} | Document: ${chunk.sourceDocName} | ${pageInfo} | Section: ${chunk.section} | Heading: ${chunk.heading}]\n` +
        `${chunk.text.trim()}`;

      const blockTokens = Math.ceil(block.length / 4);

      if (accumulatedTokens + blockTokens <= config.MAX_CONTEXT_TOKENS) {
        contextBlocks.push(block);
        accumulatedTokens += blockTokens;

        const snippet = extractSupportingSnippet(chunk.text, options?.query);
        sourcesList.push({
          documentId: chunk.documentId,
          docName: chunk.sourceDocName,
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
          section: chunk.section,
          heading: chunk.heading,
          snippet,
          score: item.score,
        });
      }
    }

    return {
      contextString: contextBlocks.join('\n\n---\n\n'),
      sourcesList,
      totalTokensEstimate: accumulatedTokens,
    };
  }
}

export const contextBuilder = new ContextBuilder();
