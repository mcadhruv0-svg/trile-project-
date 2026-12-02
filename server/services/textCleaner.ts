import { ExtractedPage } from '../db/models';

/**
 * Text Cleaning Layer
 * Normalizes extraction noise, fixes broken hyphenations outside code blocks,
 * removes isolated page numbers at page edges without deleting body numerals,
 * and strips verified cross-page running headers/footers while preserving
 * headings, definitions, numbered lists, math formulas, and tables.
 */

export interface CleanedPageResult {
  pageNumber: number;
  cleanedText: string;
  extractionMethod: 'text' | 'ocr';
}

interface EdgeLineCandidate {
  topSignatures: Set<string>;
  bottomSignatures: Set<string>;
}

export class TextCleaner {
  private normalizeEdgeSignature(line: string): string {
    return line
      .trim()
      .replace(/[ \t]+/g, ' ')
      .replace(/\d+/g, '#')
      .toLowerCase();
  }

  private isProtectedEducationalLine(trimmed: string): boolean {
    if (!trimmed) return true;
    if (/^(#{1,6}\s|```|\|)/.test(trimmed)) return true;
    if (/^[-*+•◦▪‣]\s+/.test(trimmed)) return true;
    if (/^\d+[.)]\s+/.test(trimmed)) return true;
    if (/^(chapter|unit|module|definition|theorem|lemma|algorithm|corollary|example|topic)\b/i.test(trimmed)) {
      return true;
    }
    if (/^\d+(\.\d+)+\s+[A-Za-z]/.test(trimmed)) return true;
    return false;
  }

  private isStandaloneEdgePageNumber(trimmed: string, pageNumber: number): boolean {
    if (/^page\s*\d+(\s*(of|\/)\s*\d+)?$/i.test(trimmed)) {
      return true;
    }
    if (/^[-–—]\s*\d+\s*[-–—]$/.test(trimmed)) {
      return true;
    }
    if (/^\d{1,4}$/.test(trimmed)) {
      const val = parseInt(trimmed, 10);
      // At page margin edges, accept exact pageNumber or plausible small page indicator
      return val === pageNumber || (val >= 1 && val <= 2000);
    }
    return false;
  }

  /**
   * Detects repeated edge lines appearing at outermost top or bottom margins across >= 50% of pages
   * (minimum 3 pages, and only on pages with >= 5 non-empty lines) so short slide/scan pages and
   * genuine course content in body paragraphs are never stripped.
   */
  private detectRepeatedEdgePatterns(pages: ExtractedPage[]): {
    repeatedTop: Set<string>;
    repeatedBottom: Set<string>;
  } {
    const repeatedTop = new Set<string>();
    const repeatedBottom = new Set<string>();

    if (pages.length < 3) {
      return { repeatedTop, repeatedBottom };
    }

    const minPageThreshold = Math.max(3, Math.ceil(pages.length * 0.5));
    const topCounts = new Map<string, number>();
    const bottomCounts = new Map<string, number>();

    for (const page of pages) {
      const rawLines = (page.rawText || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

      if (rawLines.length < 5) continue;

      const candidate: EdgeLineCandidate = {
        topSignatures: new Set<string>(),
        bottomSignatures: new Set<string>(),
      };

      const topSlice = rawLines.slice(0, 1);
      const bottomSlice = rawLines.slice(-1);

      for (const line of topSlice) {
        if (line.length >= 4 && line.length <= 80 && !this.isProtectedEducationalLine(line)) {
          candidate.topSignatures.add(this.normalizeEdgeSignature(line));
        }
      }
      for (const line of bottomSlice) {
        if (line.length >= 4 && line.length <= 80 && !this.isProtectedEducationalLine(line)) {
          candidate.bottomSignatures.add(this.normalizeEdgeSignature(line));
        }
      }

      candidate.topSignatures.forEach((sig) => {
        topCounts.set(sig, (topCounts.get(sig) || 0) + 1);
      });
      candidate.bottomSignatures.forEach((sig) => {
        bottomCounts.set(sig, (bottomCounts.get(sig) || 0) + 1);
      });
    }

    topCounts.forEach((count, sig) => {
      if (count >= minPageThreshold) repeatedTop.add(sig);
    });
    bottomCounts.forEach((count, sig) => {
      if (count >= minPageThreshold) repeatedBottom.add(sig);
    });

    return { repeatedTop, repeatedBottom };
  }

  cleanPages(pages: ExtractedPage[]): CleanedPageResult[] {
    const edgePatterns = this.detectRepeatedEdgePatterns(pages);
    return pages.map((page) => ({
      pageNumber: page.pageNumber,
      cleanedText: this.cleanPageText(page.rawText, page.pageNumber, edgePatterns),
      extractionMethod: page.extractionMethod,
    }));
  }

  cleanPageText(
    rawText: string,
    pageNumber: number,
    edgePatterns?: { repeatedTop: Set<string>; repeatedBottom: Set<string> }
  ): string {
    if (!rawText) return '';

    let text = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    // Clean control characters early while keeping standard whitespace & Unicode math/punctuation
    text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/g, '');

    const lines = text.split('\n');

    // Identify outermost edge indices for page-number & repeated header/footer stripping
    const nonEmptyIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim().length > 0) {
        nonEmptyIndices.push(i);
      }
    }
    const topEdgeIndices = new Set(nonEmptyIndices.slice(0, 2));
    const bottomEdgeIndices = new Set(nonEmptyIndices.slice(-2));
    const firstNonEmptyIdx = nonEmptyIndices[0];
    const lastNonEmptyIdx = nonEmptyIndices[nonEmptyIndices.length - 1];
    const allowRepeatedHeaderFooterStrip = nonEmptyIndices.length >= 5;

    let inCodeFence = false;
    const cleanedLines: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();

      if (trimmed.startsWith('```')) {
        inCodeFence = !inCodeFence;
        cleanedLines.push(rawLine.trimEnd());
        continue;
      }

      if (inCodeFence) {
        // Preserve code block indentation and numeric constants verbatim
        cleanedLines.push(rawLine.replace(/\s+$/g, ''));
        continue;
      }

      const isTopEdge = topEdgeIndices.has(i);
      const isBottomEdge = bottomEdgeIndices.has(i);

      if (trimmed.length > 0 && (isTopEdge || isBottomEdge)) {
        // Never remove a line adjacent to a table row if it looks like a numeric value
        const prevTrim = i > 0 ? lines[i - 1].trim() : '';
        const nextTrim = i + 1 < lines.length ? lines[i + 1].trim() : '';
        const nearTableOrMath = prevTrim.startsWith('|') || nextTrim.startsWith('|');

        if (!nearTableOrMath && this.isStandaloneEdgePageNumber(trimmed, pageNumber)) {
          continue;
        }

        if (/^(all rights reserved|confidential|internal circulation only)$/i.test(trimmed)) {
          continue;
        }

        if (
          allowRepeatedHeaderFooterStrip &&
          edgePatterns &&
          !this.isProtectedEducationalLine(trimmed)
        ) {
          const sig = this.normalizeEdgeSignature(trimmed);
          if (
            (i === firstNonEmptyIdx && edgePatterns.repeatedTop.has(sig)) ||
            (i === lastNonEmptyIdx && edgePatterns.repeatedBottom.has(sig))
          ) {
            continue;
          }
        }
      }

      // Collapse redundant horizontal spaces outside code blocks while keeping leading Markdown structure clean
      let normalized = trimmed.replace(/[ \t]+/g, ' ');
      normalized = normalized.replace(/(\b[a-zA-Z]\b)\s+(\b[a-zA-Z]\b)\s+(\b[a-zA-Z]\b)/g, (match) => {
        const compact = match.replace(/\s+/g, '');
        if (compact.length >= 3 && /^[A-Z]+$/.test(compact)) {
          return compact;
        }
        return match;
      });
      cleanedLines.push(normalized);
    }

    // Rejoin and fix hyphenated line breaks ONLY outside fenced code blocks
    const segments = cleanedLines.join('\n').split(/(```[\s\S]*?```)/g);
    const merged = segments
      .map((seg) => {
        if (seg.startsWith('```')) return seg;
        return seg
          .replace(/([a-zA-Z]{2,})-\n([a-zA-Z]{2,})/g, '$1$2')
          .replace(/\n{3,}/g, '\n\n');
      })
      .join('');

    return merged.trim();
  }
}

export const textCleaner = new TextCleaner();
