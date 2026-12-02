/**
 * Enhanced OCR & Document Transcription Service
 * Deep multimodal transcription for scanned textbooks, handwritten student notebooks,
 * lecture notes, diagrams, and math formulas using Gemini Vision.
 */

import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import {
  AIServiceError,
  classifyGeminiError,
  getGeminiClientOrThrow,
  getGeminiOcrModels,
  getRetryDelayMs,
} from './aiClient';

export interface OCRResult {
  text: string;
  method: 'text' | 'ocr';
  wasOCRed: boolean;
}

export interface PdfPageImageInput {
  pageNumber: number;
  imageBuffer: Buffer;
}

export interface ScannedDetectionContext {
  hasLargeImage?: boolean;
  repeatedEdgeSignatures?: Set<string>;
}

const BLANK_PAGE_MARKER = /^\[?BLANK_PAGE\]?$/i;
const MAX_BATCH_IMAGE_BYTES = 3.5 * 1024 * 1024; // Keep inline payload well below API limits

export class OCRService {
  private modelCooldowns: Map<string, number> = new Map();

  private getClientOrThrow(): GoogleGenAI {
    return getGeminiClientOrThrow();
  }

  private buildOcrConfig(modelName: string, timeoutMs: number): Record<string, any> {
    const cfg: Record<string, any> = {
      abortSignal: AbortSignal.timeout(timeoutMs),
    };
    if (modelName.startsWith('gemini-4-')) {
      cfg.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }
    return cfg;
  }

  private extractResponseInfo(response: any): {
    text: string;
    finishReason: string;
    blockReason: string;
  } {
    let text = typeof response?.text === 'string' ? response.text : '';
    if (!text.trim()) {
      const parts = response?.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        text = parts
          .filter((p: any) => typeof p?.text === 'string' && !p?.thought)
          .map((p: any) => p.text)
          .join('\n');
      }
    }
    const finishReason = String(response?.candidates?.[0]?.finishReason || '');
    const blockReason = String(response?.promptFeedback?.blockReason || '');
    return {
      text: text.trim(),
      finishReason,
      blockReason,
    };
  }

  private parseOcrPageContent(raw: string): {
    text: string;
    isExplicitBlank: boolean;
    hasContent: boolean;
  } {
    const trimmed = (raw || '').trim();
    if (!trimmed) {
      return { text: '', isExplicitBlank: false, hasContent: false };
    }
    if (BLANK_PAGE_MARKER.test(trimmed)) {
      return { text: '', isExplicitBlank: true, hasContent: true };
    }
    return { text: trimmed, isExplicitBlank: false, hasContent: true };
  }

  private normalizeOcrText(raw: string): string {
    return this.parseOcrPageContent(raw).text;
  }

  private normalizeEdgeSignature(line: string): string {
    return line
      .trim()
      .replace(/[ \t]+/g, ' ')
      .replace(/\d+/g, '#')
      .toLowerCase();
  }

  private stripBoilerplateForDensityCheck(
    pageText: string,
    repeatedEdgeSignatures?: Set<string>
  ): string {
    if (!pageText) return '';
    const lines = pageText
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const meaningfulLines = lines.filter((line, idx) => {
      const isEdge = idx <= 1 || idx >= lines.length - 2;

      // PDF parser page markers e.g. "-- 3 of 120 --"
      if (/^--\s*\d+\s+of\s+\d+\s*--$/i.test(line)) {
        return false;
      }
      // Standalone page numbers or Roman numerals at page edges
      if (
        isEdge &&
        (/^(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?$/i.test(line) ||
          /^[-–—]\s*\d{1,4}\s*[-–—]$/.test(line) ||
          /^[ivxlcdm]{1,6}$/i.test(line))
      ) {
        return false;
      }
      // Common watermarks / copyright / circulation footers
      if (
        /^(?:all rights reserved|confidential|internal circulation only|internal use only|do not distribute|draft|watermark|sample copy|copyright\s*©?.*)$/i.test(
          line
        )
      ) {
        return false;
      }
      // Repeated running headers/footers detected across the PDF
      if (isEdge && repeatedEdgeSignatures && repeatedEdgeSignatures.size > 0) {
        const sig = this.normalizeEdgeSignature(line);
        if (repeatedEdgeSignatures.has(sig)) {
          return false;
        }
      }
      return true;
    });

    return meaningfulLines.join(' ').trim();
  }

  private isPermanentGlobalError(classified: AIServiceError): boolean {
    return (
      classified.code === 'GEMINI_API_KEY_MISSING' ||
      classified.code === 'GEMINI_API_KEY_INVALID' ||
      classified.code === 'GEMINI_INVALID_REQUEST'
    );
  }

  private recordModelFailure(modelName: string, classified: AIServiceError): void {
    if (classified.statusCode === 404) {
      this.modelCooldowns.set(modelName, Date.now() + 5 * 60_000);
      return;
    }
    const defaultCooldown =
      classified.code === 'GEMINI_RATE_LIMIT'
        ? 12_000
        : classified.code === 'GEMINI_UNAVAILABLE'
        ? 10_000
        : 6_000;
    const cooldownMs = classified.retryAfterMs
      ? Math.min(30_000, Math.max(defaultCooldown, classified.retryAfterMs))
      : defaultCooldown;
    this.modelCooldowns.set(modelName, Date.now() + cooldownMs);
  }

  /**
   * Evaluates whether a page or document requires multimodal OCR/Handwriting transcription.
   * Ignores repeated running headers/footers, page numbers, and watermarks so scanned pages
   * stamped with headers/footers still receive OCR, and factors in image presence.
   */
  isScannedOrLowDensity(pageText: string, context?: ScannedDetectionContext): boolean {
    if (!pageText || !pageText.trim()) {
      return true;
    }

    // High proportion of unknown/garbage symbols indicates binary scan or poor PDF encoding
    const symbolRatio =
      (pageText.match(/[\ufffd\x00-\x08\x0e-\x1f]/g) || []).length / (pageText.length || 1);
    if (symbolRatio > 0.05) {
      return true;
    }

    const stripped = this.stripBoilerplateForDensityCheck(
      pageText,
      context?.repeatedEdgeSignatures
    );
    if (stripped.length < 50) {
      return true;
    }

    const alphanumericCount = (stripped.match(/[a-zA-Z0-9]/g) || []).length;
    if (alphanumericCount < 30) {
      return true;
    }

    const wordCount = (stripped.match(/[a-zA-Z]{2,}/g) || []).length;
    if (wordCount < 6) {
      return true;
    }

    // If a large embedded raster image is present and selectable text is sparse (e.g., caption + header),
    // treat as mixed/scanned page requiring Vision OCR.
    if (context?.hasLargeImage && (alphanumericCount < 160 || wordCount < 25)) {
      return true;
    }

    return false;
  }

  /**
   * Transcribes an image file (e.g. photo of handwritten notebook page, scan, textbook diagram).
   */
  async transcribeImageFile(
    imageBuffer: Buffer,
    mimeType: string,
    docName: string
  ): Promise<{ pageNumber: number; text: string }[]> {
    const client = this.getClientOrThrow();
    if (imageBuffer.length > 10 * 1024 * 1024) {
      throw new Error(`Image "${docName}" exceeds the 10 MB OCR size limit.`);
    }

    const base64Data = imageBuffer.toString('base64');
    const safeMime = mimeType || 'image/jpeg';
    const candidateModels = getGeminiOcrModels();
    const MAX_PASSES = 3;
    const TIME_BUDGET_MS = 65_000;
    const startTime = Date.now();

    const prompt =
      `You are an expert handwriting recognition and academic document analysis engine.\n` +
      `Transcribe all handwritten and printed content from this document image ("${docName}") with highest fidelity.\n\n` +
      `INSTRUCTIONS:\n` +
      `1. Read and transcribe all handwritten text, cursive handwriting, print, student notes, definitions, theorems, formulas, and bullet points.\n` +
      `2. Structure the output with clear markdown headings (e.g. # Title, ## Section, ### Subtopic) based on the visual layout of the page.\n` +
      `3. For mathematical equations, relational algebra, or functional dependencies (e.g. A -> B), use clean markdown notation or LaTeX (e.g. $X \\to Y$).\n` +
      `4. If there is a diagram, flowchart, table, or architecture sketch, accurately transcribe its labels and describe the flow or relationships in a dedicated "### Diagram Analysis" section.\n` +
      `5. Preserve exact terminology, variable names, numbered steps, and exam questions.\n` +
      `6. Output verbatim, high-quality academic study content without adding conversational filler or inventing unseen text.`;

    let lastError: unknown = null;
    let lastRetryAfterMs: number | undefined;

    for (let pass = 0; pass < MAX_PASSES; pass++) {
      if (Date.now() - startTime >= TIME_BUDGET_MS) break;

      if (pass > 0) {
        const delayMs = getRetryDelayMs(pass - 1, 1000, lastRetryAfterMs, 15_000);
        if (Date.now() - startTime + delayMs > TIME_BUDGET_MS) break;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      const now = Date.now();
      const readyModels = candidateModels.filter((m) => now >= (this.modelCooldowns.get(m) || 0));
      const modelsToTry = readyModels.length > 0 ? readyModels : candidateModels;
      let sawRetryableFailure = false;

      for (const modelName of modelsToTry) {
        try {
          const response: any = await client.models.generateContent({
            model: modelName,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    inlineData: {
                      mimeType: safeMime,
                      data: base64Data,
                    },
                  },
                  { text: prompt },
                ],
              },
            ],
            config: this.buildOcrConfig(modelName, 30000),
          });

          const { text: rawOut } = this.extractResponseInfo(response);
          const parsed = this.parseOcrPageContent(rawOut);
          if (parsed.hasContent && !parsed.isExplicitBlank && parsed.text.length > 10) {
            return [
              {
                pageNumber: 1,
                text: parsed.text,
              },
            ];
          }
          // Try next fallback model if output was empty/unusable
        } catch (err: any) {
          lastError = err;
          const classified = classifyGeminiError(err);
          if (this.isPermanentGlobalError(classified)) {
            throw classified;
          }
          if (classified.retryAfterMs) {
            lastRetryAfterMs = Math.max(lastRetryAfterMs || 0, classified.retryAfterMs);
          }
          if (classified.retryable) {
            sawRetryableFailure = true;
          }
          this.recordModelFailure(modelName, classified);
        }
      }

      if (!sawRetryableFailure) {
        break;
      }
    }

    if (lastError) {
      throw classifyGeminiError(lastError);
    }

    throw new Error(`OCR could not extract readable text from image "${docName}".`);
  }

  /**
   * Transcribes a small scanned PDF directly using multimodal Gemini.
   * For multi-page (>6 pages) or larger scanned PDFs, use transcribePdfPageBatch on rendered page images.
   */
  async transcribeScannedPDF(
    pdfBuffer: Buffer,
    docName: string
  ): Promise<{ pageNumber: number; text: string }[] | null> {
    const client = this.getClientOrThrow();
    if (pdfBuffer.length > 4 * 1024 * 1024) {
      return null;
    }

    const candidateModels = getGeminiOcrModels();
    const base64Data = pdfBuffer.toString('base64');
    const MAX_PASSES = 3;
    const TIME_BUDGET_MS = 75_000;
    const startTime = Date.now();

    const prompt =
      `You are an advanced academic handwriting and scanned document transcription engine.\n` +
      `The uploaded PDF ("${docName}") contains scanned pages, printed textbook chapters, or handwritten student lecture notes.\n\n` +
      `TRANSCRIPTION RULES:\n` +
      `1. Read and transcribe all pages thoroughly. Transcribe handwritten notes, cursive writing, margin annotations, bullet points, tables, and exercises.\n` +
      `2. Format each page with clear markdown headers (# for topics, ## for subtopics, - for lists).\n` +
      `3. For handwritten mathematical equations, schemas, or algorithms, transcribe them accurately.\n` +
      `4. For diagrams, flowcharts, or figures, describe their labels, components, and relationships under a "### Diagram / Visual Content" subsection on that page.\n` +
      `5. CRITICAL: Delimit EVERY page explicitly using the exact delimiter format:\n` +
      `=== Page N ===\n` +
      `For example:\n` +
      `=== Page 1 ===\n` +
      `# Topic Name\n` +
      `Content...\n\n` +
      `=== Page 2 ===\n` +
      `Content...\n\n` +
      `6. If a page is genuinely blank, write:\n` +
      `=== Page N ===\n[BLANK_PAGE]\n\n` +
      `Do not omit page numbers or fabricate content not visible in the document.`;

    let lastError: unknown = null;
    let lastRetryAfterMs: number | undefined;

    for (let pass = 0; pass < MAX_PASSES; pass++) {
      if (Date.now() - startTime >= TIME_BUDGET_MS) break;

      if (pass > 0) {
        const delayMs = getRetryDelayMs(pass - 1, 1200, lastRetryAfterMs, 15_000);
        if (Date.now() - startTime + delayMs > TIME_BUDGET_MS) break;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      const now = Date.now();
      const readyModels = candidateModels.filter((m) => now >= (this.modelCooldowns.get(m) || 0));
      const modelsToTry = readyModels.length > 0 ? readyModels : candidateModels;
      let sawRetryableFailure = false;

      for (const modelName of modelsToTry) {
        try {
          const response: any = await client.models.generateContent({
            model: modelName,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    inlineData: {
                      mimeType: 'application/pdf',
                      data: base64Data,
                    },
                  },
                  { text: prompt },
                ],
              },
            ],
            config: this.buildOcrConfig(modelName, 40000),
          });

          const { text: outputText } = this.extractResponseInfo(response);
          if (outputText.length > 20) {
            const pageRegex = /===\s*Page\s*(\d+)\s*===([\s\S]*?)(?====\s*Page\s*\d+\s*===|$)/gi;
            const pages: { pageNumber: number; text: string }[] = [];
            let match: RegExpExecArray | null;

            while ((match = pageRegex.exec(outputText)) !== null) {
              const pageNum = parseInt(match[1], 10);
              const parsed = this.parseOcrPageContent(match[2] || '');
              if (!isNaN(pageNum) && pageNum > 0 && parsed.hasContent) {
                pages.push({ pageNumber: pageNum, text: parsed.text });
              }
            }

            if (pages.length > 0) {
              return pages;
            }
          }
          // HTTP 200 with empty/unusable markers: continue to next fallback model rather than breaking prematurely
        } catch (err: any) {
          lastError = err;
          const classified = classifyGeminiError(err);
          if (this.isPermanentGlobalError(classified)) {
            throw classified;
          }
          if (classified.retryAfterMs) {
            lastRetryAfterMs = Math.max(lastRetryAfterMs || 0, classified.retryAfterMs);
          }
          if (classified.retryable) {
            sawRetryableFailure = true;
          }
          this.recordModelFailure(modelName, classified);
        }
      }

      if (!sawRetryableFailure) {
        break;
      }
    }

    if (lastError) {
      throw classifyGeminiError(lastError);
    }

    return null;
  }

  /**
   * Fallback structured study-note extraction for a single page when verbatim OCR
   * yields empty output (e.g., RECITATION filter on textbook code/prose or visual-only slide).
   */
  private async extractSinglePageStudyNotesFallback(
    page: PdfPageImageInput,
    docName: string
  ): Promise<{ text: string; isExplicitBlank: boolean } | null> {
    const client = this.getClientOrThrow();
    const parts: any[] = [
      {
        inlineData: {
          mimeType: 'image/png',
          data: page.imageBuffer.toString('base64'),
        },
      },
      {
        text:
          `You are helping a student build personal study notes from page ${page.pageNumber} of "${docName}".\n` +
          `Summarize and explain ALL visible educational concepts, headings, definitions, formulas, code behavior, table values, and diagram labels from this page image in your own clear academic study-note phrasing.\n` +
          `If the page is completely blank, decorative, or contains no readable study content at all, output exact token: [BLANK_PAGE]\n` +
          `Do not invent topics not shown in the image.`,
      },
    ];

    for (const modelName of getGeminiOcrModels()) {
      try {
        const response: any = await client.models.generateContent({
          model: modelName,
          contents: [{ role: 'user', parts }],
          config: this.buildOcrConfig(modelName, 30000),
        });
        const { text: outputText, finishReason, blockReason } = this.extractResponseInfo(response);
        const parsed = this.parseOcrPageContent(outputText);
        if (parsed.hasContent) {
          return { text: parsed.text, isExplicitBlank: parsed.isExplicitBlank };
        }
        console.warn(
          `[OCR Fallback] Empty response for "${docName}" page ${page.pageNumber} on ${modelName} (finishReason=${finishReason || 'none'}, blockReason=${blockReason || 'none'})`
        );
      } catch (err: any) {
        const classified = classifyGeminiError(err);
        if (this.isPermanentGlobalError(classified)) {
          throw classified;
        }
        this.recordModelFailure(modelName, classified);
      }
    }

    return null;
  }

  /**
   * Transcribes a bounded batch of rendered PDF page images via multimodal Gemini Vision.
   * Automatically splits batches if total binary image bytes exceed MAX_BATCH_IMAGE_BYTES.
   */
  async transcribePdfPageBatch(
    pages: PdfPageImageInput[],
    docName: string
  ): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    if (pages.length === 0) {
      return result;
    }

    const client = this.getClientOrThrow();

    const totalBytes = pages.reduce((sum, p) => sum + p.imageBuffer.length, 0);
    if (pages.length > 1 && totalBytes > MAX_BATCH_IMAGE_BYTES) {
      const mid = Math.ceil(pages.length / 2);
      const left = await this.transcribePdfPageBatch(pages.slice(0, mid), docName);
      const right = await this.transcribePdfPageBatch(pages.slice(mid), docName);
      left.forEach((v, k) => result.set(k, v));
      right.forEach((v, k) => result.set(k, v));
      return result;
    }

    const pageNumbers = pages.map((p) => p.pageNumber);
    const parts: any[] = [];
    for (const p of pages) {
      parts.push({ text: `Page ${p.pageNumber} image:` });
      parts.push({
        inlineData: {
          mimeType: 'image/png',
          data: p.imageBuffer.toString('base64'),
        },
      });
    }

    parts.push({
      text:
        `You are an accurate academic OCR and document transcription engine for "${docName}".\n` +
        `Transcribe ALL printed text, handwritten notes, headings, tables, formulas, lists, captions, and diagram labels from these exact pages (${pageNumbers.join(', ')}).\n\n` +
        `STRICT OUTPUT FORMAT:\n` +
        `1. Prefix EVERY page's content with the exact marker on its own line:\n` +
        `=== Page N ===\n` +
        `(where N is one of: ${pageNumbers.join(', ')})\n` +
        `2. If a page contains diagrams, figures, or visual slides with text/labels, transcribe all visible text/labels and provide a concise factual description of the diagram under "### Visual / Diagram Content".\n` +
        `3. If a page is completely blank with no text or visual content, output:\n` +
        `=== Page N ===\n[BLANK_PAGE]\n` +
        `4. Output ONLY faithful transcriptions of what appears in each page image. Never invent, extrapolate, or add conversational commentary.`,
    });

    const MAX_TRANSIENT_PASSES = 4;
    const TIME_BUDGET_MS = 85_000;
    const startTime = Date.now();
    let lastError: unknown = null;
    let lastRetryAfterMs: number | undefined;
    let batchMatched = false;
    let sawEmptyModelResponse = false;
    let lastFinishReason = '';

    for (let pass = 0; pass < MAX_TRANSIENT_PASSES && !batchMatched; pass++) {
      if (Date.now() - startTime >= TIME_BUDGET_MS) break;

      const ocrModels = getGeminiOcrModels();
      const now = Date.now();
      const nonCooledModels = ocrModels.filter(
        (m) => now >= (this.modelCooldowns.get(m) || 0)
      );

      if (pass > 0 || nonCooledModels.length === 0) {
        let waitMs = getRetryDelayMs(Math.max(0, pass - 1), 1200, lastRetryAfterMs, 15_000);
        if (nonCooledModels.length === 0) {
          const earliestReady = Math.min(
            ...ocrModels.map((m) => this.modelCooldowns.get(m) || 0)
          );
          const remaining = Math.max(0, earliestReady - now);
          waitMs = Math.min(15_000, Math.max(waitMs, remaining + 200));
        }
        if (Date.now() - startTime + waitMs > TIME_BUDGET_MS) break;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }

      const checkNow = Date.now();
      const readyModels = ocrModels.filter(
        (m) => checkNow >= (this.modelCooldowns.get(m) || 0)
      );
      const candidateModels =
        readyModels.length > 0 ? readyModels : ocrModels;
      let sawRetryableFailureInPass = false;

      for (const modelName of candidateModels) {
        try {
          const response: any = await client.models.generateContent({
            model: modelName,
            contents: [{ role: 'user', parts }],
            config: this.buildOcrConfig(modelName, 35000),
          });

          const { text: outputText, finishReason, blockReason } = this.extractResponseInfo(response);
          if (!outputText) {
            sawEmptyModelResponse = true;
            lastFinishReason = finishReason || blockReason || 'EMPTY';
            console.warn(
              `[OCR] Empty response from ${modelName} for "${docName}" pages [${pageNumbers.join(',')}] (finishReason=${finishReason || 'none'}, blockReason=${blockReason || 'none'})`
            );
            // Try the next supported fallback model on empty HTTP 200 rather than breaking early
            continue;
          }

          const pageSet = new Set(pageNumbers);
          const pageRegex = /===\s*Page\s*(\d+)\s*===([\s\S]*?)(?====\s*Page\s*\d+\s*===|$)/gi;
          let match: RegExpExecArray | null;
          let matchedCount = 0;

          while ((match = pageRegex.exec(outputText)) !== null) {
            const pageNum = parseInt(match[1], 10);
            if (pageSet.has(pageNum)) {
              const parsed = this.parseOcrPageContent(match[2] || '');
              if (parsed.hasContent) {
                result.set(pageNum, parsed.text);
                matchedCount++;
              }
            }
          }

          // Single-page batch fallback if model omitted the === Page N === header
          if (matchedCount === 0 && pages.length === 1) {
            const parsedSingle = this.parseOcrPageContent(outputText);
            if (parsedSingle.hasContent) {
              result.set(pages[0].pageNumber, parsedSingle.text);
              return result;
            }
          }

          if (matchedCount > 0) {
            batchMatched = true;
            break;
          }

          // Output lacked usable page markers: try next fallback model
          sawEmptyModelResponse = true;
          lastFinishReason = finishReason || 'UNPARSABLE_PAGE_MARKERS';
        } catch (err: any) {
          lastError = err;
          const classified = classifyGeminiError(err);
          if (this.isPermanentGlobalError(classified)) {
            throw classified;
          }
          if (classified.retryAfterMs) {
            lastRetryAfterMs = Math.max(lastRetryAfterMs || 0, classified.retryAfterMs);
          }
          if (classified.retryable) {
            sawRetryableFailureInPass = true;
          }
          this.recordModelFailure(modelName, classified);
        }
      }

      if (!batchMatched && !sawRetryableFailureInPass) {
        // Non-retryable or empty responses across all tried models -> move to omitted/study-note fallback
        break;
      }
    }

    if (batchMatched) {
      // Check if any requested page in the multi-page batch was omitted by the model
      const missingPages = pages.filter((p) => !result.has(p.pageNumber));
      if (missingPages.length > 0 && pages.length > 1) {
        console.warn(
          `[OCR] Batch for "${docName}" omitted page(s) [${missingPages.map((p) => p.pageNumber).join(', ')}]; retrying individually.`
        );
        for (const omitted of missingPages) {
          const singleResult = await this.transcribePdfPageBatch([omitted], docName);
          singleResult.forEach((txt, pNum) => result.set(pNum, txt));
        }
      }

      const stillMissing = pageNumbers.filter((n) => !result.has(n));
      if (stillMissing.length > 0) {
        throw new Error(
          `OCR failed to transcribe omitted page(s) ${stillMissing.join(', ')} of "${docName}".`
        );
      }

      return result;
    }

    // Fallback when a single page returned empty verbatim output (e.g. RECITATION/SAFETY/OTHER block)
    if (pages.length === 1 && (sawEmptyModelResponse || !lastError)) {
      const studyNotes = await this.extractSinglePageStudyNotesFallback(pages[0], docName);
      if (studyNotes !== null) {
        result.set(pages[0].pageNumber, studyNotes.text);
        return result;
      }
    }

    if (lastError) {
      const classified = classifyGeminiError(lastError);
      throw new AIServiceError(
        `OCR failed for pages ${pageNumbers[0]}–${pageNumbers[pageNumbers.length - 1]} of "${docName}": ${classified.message}`,
        classified.statusCode,
        classified.code,
        classified.retryable,
        classified.retryAfterMs
      );
    }

    throw new Error(
      `OCR returned empty results for pages ${pageNumbers[0]}–${pageNumbers[pageNumbers.length - 1]} of "${docName}"${lastFinishReason ? ` (${lastFinishReason})` : ''}.`
    );
  }

  /**
   * Normalizes an individual page's already-extracted text without fabricating placeholder text.
   */
  async processScannedPage(
    _pageNumber: number,
    rawText: string,
    _docName: string
  ): Promise<OCRResult> {
    const cleaned = rawText ? rawText.trim() : '';

    return {
      text: cleaned,
      method: 'text',
      wasOCRed: false,
    };
  }
}

export const ocrService = new OCRService();
