import { config } from '../config';
import { CleanedPage, DocumentChunk } from '../db/models';
import { structureDetector } from './structureDetector';

interface PageSegment {
  text: string;
  pageNumber: number;
  method: 'text' | 'ocr';
  section: string;
  heading: string;
}

type AtomicBlockKind = 'code' | 'table' | 'math' | 'list' | 'prose';

interface AtomicBlock {
  kind: AtomicBlockKind;
  text: string;
}

export class Chunker {
  private isTableLine(trimmed: string): boolean {
    return trimmed.startsWith('|') && trimmed.includes('|', 1);
  }

  private isTableSeparator(trimmed: string): boolean {
    return /^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)*\|?$/.test(trimmed);
  }

  private isListLine(trimmed: string): boolean {
    return /^(?:[-*+•]\s+|\d+[.)]\s+)/.test(trimmed);
  }

  /**
   * Parses a cleaned page into structure-preserving atomic blocks so code blocks,
   * Markdown tables, display math blocks, and lists are not severed across blank lines.
   */
  private splitPageIntoAtomicBlocks(pageText: string): AtomicBlock[] {
    const lines = pageText.split('\n');
    const blocks: AtomicBlock[] = [];

    let i = 0;
    while (i < lines.length) {
      const raw = lines[i];
      const trimmed = raw.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // 1. Fenced code block (``` ... ```)
      if (trimmed.startsWith('```')) {
        const buf: string[] = [raw];
        i++;
        while (i < lines.length) {
          buf.push(lines[i]);
          if (lines[i].trim().startsWith('```')) {
            i++;
            break;
          }
          i++;
        }
        blocks.push({ kind: 'code', text: buf.join('\n').trim() });
        continue;
      }

      // 2. Display math block ($$ ... $$)
      if (trimmed.startsWith('$$')) {
        const buf: string[] = [raw];
        if (!trimmed.endsWith('$$') || trimmed === '$$') {
          i++;
          while (i < lines.length) {
            buf.push(lines[i]);
            if (lines[i].trim().endsWith('$$')) {
              i++;
              break;
            }
            i++;
          }
        } else {
          i++;
        }
        blocks.push({ kind: 'math', text: buf.join('\n').trim() });
        continue;
      }

      // 3. Markdown table (| ... |)
      if (this.isTableLine(trimmed)) {
        const buf: string[] = [raw];
        i++;
        while (i < lines.length && this.isTableLine(lines[i].trim())) {
          buf.push(lines[i]);
          i++;
        }
        blocks.push({ kind: 'table', text: buf.join('\n').trim() });
        continue;
      }

      // 4. Numbered or bulleted list block (allowing single blank lines between continuation items)
      if (this.isListLine(trimmed)) {
        const buf: string[] = [raw];
        i++;
        while (i < lines.length) {
          const curTrim = lines[i].trim();
          if (this.isListLine(curTrim)) {
            buf.push(lines[i]);
            i++;
          } else if (curTrim === '' && i + 1 < lines.length && this.isListLine(lines[i + 1].trim())) {
            buf.push('');
            i++;
          } else if (curTrim !== '' && !curTrim.startsWith('#') && !curTrim.startsWith('```') && !this.isTableLine(curTrim)) {
            // Wrapped continuation line of the current list item
            buf.push(lines[i]);
            i++;
          } else {
            break;
          }
        }
        blocks.push({ kind: 'list', text: buf.join('\n').trim() });
        continue;
      }

      // 5. Standard prose / heading / definition paragraph until next blank line or special block
      const buf: string[] = [raw];
      i++;
      while (i < lines.length) {
        const curTrim = lines[i].trim();
        if (
          curTrim === '' ||
          curTrim.startsWith('```') ||
          curTrim.startsWith('$$') ||
          this.isTableLine(curTrim) ||
          this.isListLine(curTrim)
        ) {
          break;
        }
        buf.push(lines[i]);
        i++;
      }
      blocks.push({ kind: 'prose', text: buf.join('\n').trim() });
    }

    return blocks;
  }

  /**
   * Splits an oversized table only at row boundaries while repeating the header + separator
   * row on every split chunk so each piece stays a valid self-contained table.
   */
  private splitOversizedTable(tableText: string, maxChars: number): string[] {
    const rows = tableText.split('\n').filter((r) => r.trim().length > 0);
    if (rows.length <= 2) return [tableText];

    const hasHeaderSep = this.isTableSeparator(rows[1].trim());
    const headerLines = hasHeaderSep ? [rows[0], rows[1]] : [];
    const dataRows = hasHeaderSep ? rows.slice(2) : rows;
    const headerPrefix = headerLines.length > 0 ? headerLines.join('\n') : '';
    const headerCost = headerPrefix.length > 0 ? headerPrefix.length + 1 : 0;

    const pieces: string[] = [];
    let currentRows: string[] = [];
    let currentLen = headerCost;

    for (const row of dataRows) {
      if (currentRows.length > 0 && currentLen + row.length + 1 > maxChars) {
        pieces.push(headerPrefix ? `${headerPrefix}\n${currentRows.join('\n')}` : currentRows.join('\n'));
        currentRows = [row];
        currentLen = headerCost + row.length;
      } else {
        currentRows.push(row);
        currentLen += row.length + 1;
      }
    }

    if (currentRows.length > 0) {
      pieces.push(headerPrefix ? `${headerPrefix}\n${currentRows.join('\n')}` : currentRows.join('\n'));
    }

    return pieces.length > 0 ? pieces : [tableText];
  }

  private splitOversizedBlock(block: AtomicBlock, maxChars: number): string[] {
    if (block.text.length <= maxChars) return [block.text];

    if (block.kind === 'table') {
      return this.splitOversizedTable(block.text, maxChars);
    }

    // Split on line boundaries first (preserves list items, code lines, and equations)
    const lines = block.text.split('\n');
    const pieces: string[] = [];
    let buf: string[] = [];
    let bufLen = 0;

    for (const line of lines) {
      if (line.length > maxChars) {
        if (buf.length > 0) {
          pieces.push(buf.join('\n').trim());
          buf = [];
          bufLen = 0;
        }
        // Fallback: split oversized single prose line at sentence/word boundaries
        const subPieces = line.match(new RegExp(`[\\s\\S]{1,${maxChars}}(?=\\s|$)|[\\s\\S]{1,${maxChars}}`, 'g')) || [
          line,
        ];
        for (const sp of subPieces) {
          const t = sp.trim();
          if (t) pieces.push(t);
        }
        continue;
      }

      if (buf.length > 0 && bufLen + line.length + 1 > maxChars) {
        pieces.push(buf.join('\n').trim());
        buf = [line];
        bufLen = line.length;
      } else {
        buf.push(line);
        bufLen += (buf.length > 1 ? 1 : 0) + line.length;
      }
    }

    if (buf.length > 0) {
      const tail = buf.join('\n').trim();
      if (tail) pieces.push(tail);
    }

    return pieces.length > 0 ? pieces : [block.text];
  }

  /**
   * Structure-aware semantic chunking with exact page boundary tracking.
   * Preserves ~650 tokens chunk size and ~120 tokens overlap while keeping
   * tables (with header rows), fenced code blocks, math expressions, and lists intact.
   */
  chunkPages(
    documentId: string,
    userId: string,
    notebookId: string,
    sourceDocName: string,
    pages: CleanedPage[]
  ): DocumentChunk[] {
    if (!documentId || documentId === 'undefined' || !userId || !notebookId) {
      throw new Error('Invalid documentId, userId, or notebookId provided to Chunker.');
    }

    const chunks: DocumentChunk[] = [];
    const maxChars = config.CHUNK_SIZE_TOKENS * 4; // ~2600 chars (~650 tokens)
    const overlapChars = config.CHUNK_OVERLAP_TOKENS * 4; // ~480 chars (~120 tokens)

    let currentSection = 'Introduction / Overview';
    let currentHeading = '';
    let bufferSegments: PageSegment[] = [];
    let bufferCharLength = 0;
    let chunkIndex = 1;

    const buildOverlapSegments = (segments: PageSegment[]): { overlapSegments: PageSegment[]; overlapLength: number } => {
      if (overlapChars <= 0 || segments.length === 0) {
        return { overlapSegments: [], overlapLength: 0 };
      }

      const collected: PageSegment[] = [];
      let remaining = overlapChars;

      for (let i = segments.length - 1; i >= 0 && remaining > 0; i--) {
        const seg = segments[i];
        if (seg.text.length <= remaining) {
          collected.unshift({ ...seg });
          remaining -= seg.text.length + 2;
        } else {
          let tail = seg.text.slice(-remaining);
          const firstSpace = tail.search(/\s+/);
          if (firstSpace > 0 && firstSpace < tail.length - 20) {
            tail = tail.slice(firstSpace).trimStart();
          }
          if (tail.length > 0) {
            collected.unshift({
              ...seg,
              text: tail,
            });
          }
          remaining = 0;
        }
      }

      const overlapLength = collected.reduce(
        (sum, seg, idx) => sum + seg.text.length + (idx > 0 ? 2 : 0),
        0
      );
      return { overlapSegments: collected, overlapLength };
    };

    const flushBuffer = (createOverlap: boolean) => {
      if (bufferSegments.length === 0) return;

      const joinedText = bufferSegments.map((s) => s.text).join('\n\n').trim();
      if (!joinedText) {
        bufferSegments = [];
        bufferCharLength = 0;
        return;
      }

      const pageNums = bufferSegments
        .map((s) => s.pageNumber)
        .filter((n) => Number.isFinite(n) && n > 0);
      const pageStart = pageNums.length > 0 ? Math.min(...pageNums) : 1;
      const pageEnd = pageNums.length > 0 ? Math.max(...pageNums) : pageStart;

      const uniqueSections: string[] = [];
      const seenSections = new Set<string>();
      const uniqueHeadings: string[] = [];
      const seenHeadings = new Set<string>();

      for (const seg of bufferSegments) {
        for (const sPart of (seg.section || '').split(/\s*\|\s*/)) {
          const cleanSec = sPart.trim();
          if (cleanSec && !seenSections.has(cleanSec.toLowerCase())) {
            seenSections.add(cleanSec.toLowerCase());
            uniqueSections.push(cleanSec);
          }
        }
        for (const hPart of (seg.heading || '').split(/\s*\|\s*/)) {
          const cleanHead = hPart.trim();
          if (cleanHead && !seenHeadings.has(cleanHead.toLowerCase())) {
            seenHeadings.add(cleanHead.toLowerCase());
            uniqueHeadings.push(cleanHead);
          }
        }
      }

      const chunkSection = uniqueSections.join(' | ').slice(0, 220) || currentSection;
      const chunkHeading = uniqueHeadings.join(' | ').slice(0, 280) || chunkSection;
      const extractionMethod: 'text' | 'ocr' = bufferSegments.some((s) => s.method === 'ocr') ? 'ocr' : 'text';
      const chunkId = `${documentId}_chk_${chunkIndex.toString().padStart(4, '0')}`;

      chunks.push({
        id: chunkId,
        documentId,
        userId,
        notebookId,
        chunkIndex,
        pageStart,
        pageEnd: Math.max(pageStart, pageEnd),
        section: chunkSection,
        heading: chunkHeading,
        text: joinedText,
        tokenEstimate: Math.ceil(joinedText.length / 4),
        extractionMethod,
        sourceDocName,
      });

      chunkIndex++;

      if (createOverlap) {
        const { overlapSegments, overlapLength } = buildOverlapSegments(bufferSegments);
        bufferSegments = overlapSegments;
        bufferCharLength = overlapLength;
      } else {
        bufferSegments = [];
        bufferCharLength = 0;
      }
    };

    for (const page of pages) {
      const pageText = page.cleanedText;
      if (!pageText || !pageText.trim()) continue;

      const blocks = this.splitPageIntoAtomicBlocks(pageText);

      for (const block of blocks) {
        const trimmedBlock = block.text.trim();
        if (!trimmedBlock) continue;

        let blockStartsNewSection = false;
        const blockHeadings: string[] = [];

        if (block.kind === 'prose') {
          const proseLines = trimmedBlock.split('\n');
          for (let li = 0; li < proseLines.length; li++) {
            const struct = structureDetector.detectLineStructure(proseLines[li]);
            if (struct.type === 'section') {
              if (struct.title && struct.title !== currentSection) {
                blockStartsNewSection = true;
              }
              currentSection = struct.title;
              currentHeading = struct.title;
              if (struct.title) blockHeadings.push(struct.title);
            } else if (struct.type === 'heading' || struct.type === 'definition') {
              currentHeading = struct.title;
              if (struct.title) blockHeadings.push(struct.title);
            }
          }
        }

        // Do not merge unrelated chapters/major sections when the prior buffer already has meaningful text
        if (
          blockStartsNewSection &&
          bufferSegments.length > 0 &&
          bufferCharLength >= config.MIN_CHUNK_CHAR_LENGTH
        ) {
          flushBuffer(false);
        } else if (
          bufferSegments.length > 0 &&
          bufferCharLength + 2 + trimmedBlock.length > maxChars &&
          bufferCharLength >= config.MIN_CHUNK_CHAR_LENGTH * 3
        ) {
          flushBuffer(true);
        }

        const segHeading =
          blockHeadings.length > 0
            ? Array.from(new Set(blockHeadings)).join(' | ')
            : currentHeading || currentSection;

        const pieces = this.splitOversizedBlock(block, maxChars);
        for (const piece of pieces) {
          const cleanPiece = piece.trim();
          if (!cleanPiece) continue;
          if (
            bufferSegments.length > 0 &&
            bufferCharLength + 2 + cleanPiece.length > maxChars &&
            bufferCharLength >= config.MIN_CHUNK_CHAR_LENGTH * 3
          ) {
            flushBuffer(true);
          }
          bufferSegments.push({
            text: cleanPiece,
            pageNumber: page.pageNumber,
            method: page.extractionMethod,
            section: currentSection,
            heading: segHeading,
          });
          bufferCharLength += (bufferSegments.length > 1 ? 2 : 0) + cleanPiece.length;
        }
      }
    }

    const remainingText = bufferSegments.map((s) => s.text).join('\n\n').trim();
    if (remainingText.length >= config.MIN_CHUNK_CHAR_LENGTH) {
      flushBuffer(false);
    }

    return chunks;
  }
}

export const chunker = new Chunker();
