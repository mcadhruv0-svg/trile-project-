import fs from 'fs';
import os from 'os';
import path from 'path';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import WordExtractor from 'word-extractor';
import { config } from '../config';
import { ExtractedPage } from '../db/models';
import { AIServiceError } from './aiClient';
import { ocrService } from './ocrService';

export type ExtractionProgressCallback = (info: {
  processedPages: number;
  totalPages: number;
  message: string;
  status?: 'EXTRACTING' | 'OCR';
  currentStage?: string;
}) => Promise<void> | void;

export interface ExtractionOptions {
  initialOcrPages?: Map<number, string>;
  onOcrBatchCompleted?: (completedPages: Map<number, string>) => Promise<void> | void;
  /**
   * Limits how many OCR batches run in a single invocation (e.g. Vercel serverless 60s budget).
   * Remaining scanned pages are preserved via onOcrBatchCompleted checkpoints and resumed in a continuation job.
   */
  maxOcrBatchesPerRun?: number;
}

export type ResumableExtractionResult =
  | {
      completed: true;
      pages: ExtractedPage[];
    }
  | {
      completed: false;
      processedPages: number;
      totalPages: number;
      processedOcrPages: number;
      totalOcrPages: number;
      message: string;
    };

export class PDFExtractor {
  async extractPages(
    filePath: string,
    originalFileName: string,
    onProgress?: ExtractionProgressCallback,
    options?: ExtractionOptions
  ): Promise<ExtractedPage[]> {
    const buffer = fs.readFileSync(filePath);
    return this.extractPagesFromBuffer(buffer, originalFileName, onProgress, options);
  }

  /**
   * Extracts content page-by-page directly from an in-memory Buffer
   * (compatible with Supabase Storage downloads and serverless execution).
   */
  async extractPagesFromBuffer(
    dataBuffer: Buffer,
    originalFileName: string,
    onProgress?: ExtractionProgressCallback,
    options?: ExtractionOptions
  ): Promise<ExtractedPage[]> {
    const result = await this.extractPagesResumable(dataBuffer, originalFileName, onProgress, {
      ...options,
      maxOcrBatchesPerRun: Infinity,
    });
    if ('pages' in result) {
      return result.pages;
    }
    throw new Error(result.message || 'Document extraction did not complete.');
  }

  async extractPagesResumable(
    dataBuffer: Buffer,
    originalFileName: string,
    onProgress?: ExtractionProgressCallback,
    options?: ExtractionOptions
  ): Promise<ResumableExtractionResult> {
    const ext = path.extname(originalFileName).toLowerCase();

    if (ext === '.txt' || ext === '.md') {
      return { completed: true, pages: await this.extractFromTextBuffer(dataBuffer) };
    }

    if (ext === '.docx') {
      return { completed: true, pages: await this.extractFromDocxBuffer(dataBuffer, originalFileName) };
    }

    if (ext === '.doc') {
      return { completed: true, pages: await this.extractFromDocBuffer(dataBuffer, originalFileName) };
    }

    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      return {
        completed: true,
        pages: await this.extractFromImageBuffer(dataBuffer, originalFileName, ext),
      };
    }

    return this.extractFromPDFBufferResumable(dataBuffer, originalFileName, onProgress, options);
  }

  private async extractFromTextBuffer(dataBuffer: Buffer): Promise<ExtractedPage[]> {
    const content = dataBuffer.toString('utf-8');
    const lines = content.split('\n');
    const pages: ExtractedPage[] = [];

    const linesPerPage = 45;
    let currentPageNum = 1;

    for (let i = 0; i < lines.length; i += linesPerPage) {
      const pageLines = lines.slice(i, i + linesPerPage).join('\n');
      if (pageLines.trim().length > 0) {
        pages.push({
          pageNumber: currentPageNum++,
          rawText: pageLines,
          charCount: pageLines.length,
          extractionMethod: 'text',
        });
      }
    }

    if (pages.length === 0) {
      pages.push({
        pageNumber: 1,
        rawText: content,
        charCount: content.length,
        extractionMethod: 'text',
      });
    }

    return pages;
  }

  private async extractFromImageBuffer(
    dataBuffer: Buffer,
    originalFileName: string,
    ext: string
  ): Promise<ExtractedPage[]> {
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
    };
    const mimeType = mimeMap[ext] || 'image/jpeg';

    const transcribed = await ocrService.transcribeImageFile(dataBuffer, mimeType, originalFileName);
    if (!transcribed || transcribed.length === 0 || !transcribed[0].text.trim()) {
      throw new Error(`OCR extracted no readable content from image "${originalFileName}".`);
    }

    return transcribed.map((p) => ({
      pageNumber: p.pageNumber,
      rawText: p.text,
      charCount: p.text.length,
      extractionMethod: 'ocr',
    }));
  }

  private async extractFromDocxBuffer(dataBuffer: Buffer, originalFileName: string): Promise<ExtractedPage[]> {
    try {
      let text = '';
      try {
        const mdResult = await mammoth.convertToMarkdown({ buffer: dataBuffer });
        text = mdResult?.value?.trim() || '';
      } catch (e) {
        console.warn('Docx markdown conversion note:', e);
      }

      if (!text) {
        const rawResult = await mammoth.extractRawText({ buffer: dataBuffer });
        text = rawResult?.value?.trim() || '';
      }

      if (text && text.length > 0) {
        return this.paginateTextContent(text, originalFileName);
      }
    } catch (err) {
      console.warn(`Docx primary extraction failed for ${originalFileName}, trying word-extractor fallback:`, err);
    }

    return this.extractFromDocBuffer(dataBuffer, originalFileName);
  }

  private async extractFromDocBuffer(dataBuffer: Buffer, originalFileName: string): Promise<ExtractedPage[]> {
    const tmpPath = path.join(os.tmpdir(), `studyai_doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.doc`);
    let lastError: string | null = null;
    try {
      fs.writeFileSync(tmpPath, dataBuffer);
      const extractor = new WordExtractor();
      const extracted = await extractor.extract(tmpPath);
      const body = extracted?.getBody()?.trim() || '';
      if (body && body.length > 0) {
        return this.paginateTextContent(body, originalFileName);
      }
    } catch (err: any) {
      lastError = err?.message || String(err);
      console.warn(`WordExtractor failed for ${originalFileName}:`, err);
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    }

    try {
      const rawResult = await mammoth.extractRawText({ buffer: dataBuffer });
      const text = rawResult?.value?.trim() || '';
      if (text && text.length > 0) {
        return this.paginateTextContent(text, originalFileName);
      }
    } catch (err: any) {
      if (!lastError) {
        lastError = err?.message || String(err);
      }
    }

    throw new Error(
      `Unable to extract readable text from Word document "${originalFileName}". The file may be empty, corrupted, password-protected, or in an unsupported legacy binary format${lastError ? ` (${lastError})` : ''}.`
    );
  }

  private paginateTextContent(content: string, originalFileName: string): ExtractedPage[] {
    const trimmed = (content || '').trim();
    if (!trimmed) {
      throw new Error(`Document "${originalFileName}" contains no readable text content.`);
    }

    const lines = content.split('\n');
    const pages: ExtractedPage[] = [];
    const linesPerPage = 45;
    let currentPageNum = 1;

    for (let i = 0; i < lines.length; i += linesPerPage) {
      const pageLines = lines.slice(i, i + linesPerPage).join('\n');
      if (pageLines.trim().length > 0) {
        pages.push({
          pageNumber: currentPageNum++,
          rawText: pageLines,
          charCount: pageLines.length,
          extractionMethod: 'text',
        });
      }
    }

    if (pages.length === 0) {
      throw new Error(`Document "${originalFileName}" contains no readable text content.`);
    }

    return pages;
  }

  private detectPDFPageCount(buffer: Buffer): number {
    try {
      const binaryString = buffer.toString('binary');
      const countMatch = binaryString.match(/\/Type\s*\/Pages[^>]*\/Count\s+(\d+)/i);
      if (countMatch && countMatch[1]) {
        const count = parseInt(countMatch[1], 10);
        if (!isNaN(count) && count > 0 && count < 2000) {
          return count;
        }
      }

      const pageMatches = binaryString.match(/\/Type\s*\/Page\b(?!\s*s)/gi);
      if (pageMatches && pageMatches.length > 0) {
        return pageMatches.length;
      }
    } catch (err) {
      console.warn('Could not inspect PDF binary for page count:', err);
    }
    return 0;
  }

  private async extractFromPDFBufferResumable(
    dataBuffer: Buffer,
    originalFileName: string,
    onProgress?: ExtractionProgressCallback,
    options?: ExtractionOptions
  ): Promise<ResumableExtractionResult> {
    const detectedTotalPages = this.detectPDFPageCount(dataBuffer);
    const pagesList: { pageNumber: number; text: string }[] = [];
    let parserTotalPages = 0;

    let parser: any;
    try {
      parser = new PDFParse({ data: new Uint8Array(dataBuffer) });
      try {
        const result = await parser.getText();
        if (result && typeof result.total === 'number' && result.total > 0) {
          parserTotalPages = result.total;
        }
        if (result && Array.isArray(result.pages) && result.pages.length > 0) {
          for (const p of result.pages) {
            pagesList.push({
              pageNumber: p.num || pagesList.length + 1,
              text: p.text || '',
            });
          }
        } else if (result && typeof result.text === 'string' && result.text.trim().length > 0) {
          const rawPages = result.text.split(/\f/g);
          rawPages.forEach((pText: string, idx: number) => {
            pagesList.push({ pageNumber: idx + 1, text: pText });
          });
        }
      } catch (err: any) {
        const errName = String(err?.name || '');
        const errMsg = String(err?.message || err || '');
        if (errName === 'PasswordException' || /password|encrypted/i.test(errMsg)) {
          throw new Error(
            `PDF "${originalFileName}" is password-protected or encrypted. Please remove the password and re-upload.`
          );
        }
        if (errName === 'InvalidPDFException' || /invalid pdf/i.test(errMsg)) {
          throw new Error(
            `File "${originalFileName}" is corrupted or not a valid PDF document.`
          );
        }
        console.warn('PDFParse text extraction note, checking OCR fallback:', errMsg);
      }

      const targetPageCount = Math.max(
        pagesList.length,
        parserTotalPages > 0 ? parserTotalPages : 0,
        detectedTotalPages > 0 ? detectedTotalPages : 0,
        1
      );

      if (targetPageCount > pagesList.length) {
        const existingPageNums = new Set(pagesList.map((p) => p.pageNumber));
        for (let i = 1; i <= targetPageCount; i++) {
          if (!existingPageNums.has(i)) {
            pagesList.push({ pageNumber: i, text: '' });
          }
        }
      }

      pagesList.sort((a, b) => a.pageNumber - b.pageNumber);

      // Compute repeated top/bottom edge signatures across pages so running headers/footers/page numbers
      // do not mask scanned pages during low-density detection.
      const edgeSigCounts = new Map<string, number>();
      if (pagesList.length >= 2) {
        for (const p of pagesList) {
          const lines = (p.text || '')
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '\n')
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0);
          if (lines.length === 0) continue;
          const seenOnPage = new Set<string>();
          for (const edgeLine of [lines[0], lines[lines.length - 1]]) {
            if (edgeLine && edgeLine.length <= 100) {
              const sig = edgeLine.replace(/[ \t]+/g, ' ').replace(/\d+/g, '#').toLowerCase();
              seenOnPage.add(sig);
            }
          }
          seenOnPage.forEach((sig) => edgeSigCounts.set(sig, (edgeSigCounts.get(sig) || 0) + 1));
        }
      }
      const repeatedEdgeThreshold = Math.max(2, Math.ceil(pagesList.length * 0.4));
      const repeatedEdgeSignatures = new Set<string>();
      edgeSigCounts.forEach((count, sig) => {
        if (count >= repeatedEdgeThreshold) {
          repeatedEdgeSignatures.add(sig);
        }
      });

      // Check embedded large images on sparse/borderline pages so mixed PDFs with captions/headers + scanned figures trigger OCR.
      const largeImagePages = new Set<number>();
      const imageCheckCandidates = pagesList
        .filter((p) => (p.text?.replace(/[^a-zA-Z0-9]/g, '').length || 0) < 260)
        .map((p) => p.pageNumber);

      if (imageCheckCandidates.length > 0 && typeof parser.getImage === 'function') {
        try {
          const imgRes = await parser.getImage({
            partial: imageCheckCandidates,
            imageThreshold: 120,
            imageBuffer: false,
            imageDataUrl: false,
          });
          for (const pageImgs of imgRes?.pages || []) {
            if (Array.isArray(pageImgs?.images) && pageImgs.images.length > 0) {
              largeImagePages.add(pageImgs.pageNumber);
            }
          }
        } catch (imgErr) {
          console.warn('[PDFExtractor] Optional image-presence inspection skipped:', imgErr);
        }
      }

      const totalTextLength = pagesList.reduce((acc, p) => acc + (p.text?.trim()?.length || 0), 0);
      const avgCharsPerPage = totalTextLength / (targetPageCount || 1);
      const lowDensityPages = pagesList.filter((p) =>
        ocrService.isScannedOrLowDensity(p.text, {
          hasLargeImage: largeImagePages.has(p.pageNumber),
          repeatedEdgeSignatures,
        })
      );
      const lowDensityPageSet = new Set(lowDensityPages.map((p) => p.pageNumber));
      const selectableTextChars = pagesList
        .filter((p) => !lowDensityPageSet.has(p.pageNumber))
        .reduce((acc, p) => acc + (p.text?.replace(/[^a-zA-Z0-9]/g, '').length || 0), 0);
      const isPredominantlyScanned =
        totalTextLength < 250 ||
        (avgCharsPerPage < 60 && lowDensityPages.length >= Math.max(1, Math.ceil(targetPageCount * 0.7)));

      if (onProgress) {
        const selectableCount = Math.max(0, targetPageCount - lowDensityPages.length);
        await onProgress({
          processedPages: selectableCount,
          totalPages: targetPageCount,
          status: lowDensityPages.length > 0 ? 'OCR' : 'EXTRACTING',
          currentStage:
            lowDensityPages.length > 0
              ? `Detected ${lowDensityPages.length} scanned page(s) across ${targetPageCount} pages`
              : `Extracted text across ${targetPageCount} pages`,
          message:
            lowDensityPages.length > 0
              ? `Running Optical Character Recognition on ${lowDensityPages.length} scanned/low-density page(s) out of ${targetPageCount}...`
              : `Completed selectable text extraction across ${targetPageCount} page(s)...`,
        });
      }

      const ocrTextByPage = new Map<number, string>();
      const pageOcrErrors = new Map<number, string>();
      if (options?.initialOcrPages && options.initialOcrPages.size > 0) {
        options.initialOcrPages.forEach((txt, pNum) => {
          if (lowDensityPageSet.has(pNum)) {
            ocrTextByPage.set(pNum, txt);
          }
        });
      }
      let lastOcrError: Error | null = null;

      if (lowDensityPages.length > 0) {
        let remainingOcrPages = lowDensityPages
          .map((p) => p.pageNumber)
          .filter((num) => !ocrTextByPage.has(num));

        // Fast inline PDF path only for genuinely small scanned PDFs (<= 6 pages and <= 4 MB)
        if (
          remainingOcrPages.length > 0 &&
          isPredominantlyScanned &&
          targetPageCount <= 6 &&
          dataBuffer.length <= 4 * 1024 * 1024
        ) {
          try {
            const inlineOcrPages = await ocrService.transcribeScannedPDF(dataBuffer, originalFileName);
            if (inlineOcrPages && inlineOcrPages.length > 0) {
              const validSet = new Set(pagesList.map((p) => p.pageNumber));
              const newlyCompleted = new Map<number, string>();
              for (const gp of inlineOcrPages) {
                if (validSet.has(gp.pageNumber)) {
                  ocrTextByPage.set(gp.pageNumber, gp.text);
                  newlyCompleted.set(gp.pageNumber, gp.text);
                }
              }
              if (newlyCompleted.size > 0 && options?.onOcrBatchCompleted) {
                await Promise.resolve(options.onOcrBatchCompleted(newlyCompleted)).catch(() => {});
              }
              remainingOcrPages = remainingOcrPages.filter((num) => !ocrTextByPage.has(num));
            }
          } catch (err: any) {
            if (
              err instanceof AIServiceError &&
              (err.code === 'GEMINI_API_KEY_MISSING' || err.code === 'GEMINI_API_KEY_INVALID') &&
              selectableTextChars < 100
            ) {
              throw err;
            }
            lastOcrError = err instanceof Error ? err : new Error(String(err));
            console.warn('Inline scanned PDF OCR note, continuing with batched page OCR:', err?.message || err);
          }
        }

        // Render page images sequentially through a render queue lock to avoid pdfjs-dist canvas state contention,
        // while dispatching up to OCR_CONCURRENCY Gemini Vision requests in parallel to accelerate large scanned books.
        if (remainingOcrPages.length > 0) {
          const OCR_BATCH_SIZE = config.OCR_BATCH_SIZE || 3;
          const OCR_CONCURRENCY = config.IS_VERCEL ? 2 : 3;
          const totalLowDensity = lowDensityPages.length;
          const alreadyDoneBeforeLoop = totalLowDensity - remainingOcrPages.length;
          let completedOcrTargets = 0;
          let fatalError: Error | null = null;

          // Mutex serializing pdfjs-dist getScreenshot() calls
          let renderChain: Promise<any> = Promise.resolve();
          const renderPagesSequentially = (batchPageNums: number[]) => {
            const run = async () => {
              const ss = await parser.getScreenshot({
                partial: batchPageNums,
                desiredWidth: 960,
                imageBuffer: true,
                imageDataUrl: false,
              });

              const batchSet = new Set(batchPageNums);
              const batchInputs = (ss?.pages || [])
                .filter((shot: any) => batchSet.has(shot.pageNumber) && shot.data && shot.data.length > 0)
                .map((shot: any) => ({
                  pageNumber: shot.pageNumber,
                  imageBuffer: Buffer.from(shot.data),
                }));

              const renderedSet = new Set(batchInputs.map((b: any) => b.pageNumber));
              const unrenderedPages = batchPageNums.filter((num) => !renderedSet.has(num));
              if (batchInputs.length === 0 || unrenderedPages.length > 0) {
                throw new Error(
                  `Could not render page image(s) for page(s) ${unrenderedPages.join(', ') || batchPageNums.join(', ')} of "${originalFileName}".`
                );
              }
              return batchInputs;
            };
            const p = renderChain.then(run, run);
            renderChain = p.catch(() => {});
            return p;
          };

          const processPageBatch = async (batchPageNums: number[]) => {
            const batchInputs = await renderPagesSequentially(batchPageNums);
            try {
              const batchResult = await ocrService.transcribePdfPageBatch(batchInputs, originalFileName);
              batchResult.forEach((text, pageNum) => {
                ocrTextByPage.set(pageNum, text);
              });
              if (batchResult.size > 0 && options?.onOcrBatchCompleted) {
                await Promise.resolve(options.onOcrBatchCompleted(batchResult)).catch(() => {});
              }
            } finally {
              // Release rendered PNG buffers immediately after each batch completes
              batchInputs.length = 0;
            }
          };

          const retrySinglePage = async (singlePage: number) => {
            const maxSingleAttempts = 2;
            let lastSingleErr: unknown = null;
            for (let attempt = 1; attempt <= maxSingleAttempts; attempt++) {
              if (ocrTextByPage.has(singlePage)) return;
              try {
                await processPageBatch([singlePage]);
                return;
              } catch (singleErr: any) {
                lastSingleErr = singleErr;
                const isAuthFatal =
                  singleErr instanceof AIServiceError &&
                  (singleErr.code === 'GEMINI_API_KEY_MISSING' || singleErr.code === 'GEMINI_API_KEY_INVALID');
                if (isAuthFatal) {
                  throw singleErr;
                }
                const isRetryable =
                  !(singleErr instanceof AIServiceError) || singleErr.retryable;
                if (!isRetryable || attempt >= maxSingleAttempts) {
                  break;
                }
                await new Promise((r) => setTimeout(r, 1200 * attempt));
              }
            }
            const errObj =
              lastSingleErr instanceof Error
                ? lastSingleErr
                : new Error(String(lastSingleErr || 'Single-page OCR failed'));
            lastOcrError = errObj;
            pageOcrErrors.set(singlePage, errObj.message);
            console.warn(
              `[PDFExtractor] Recording page-level OCR error for "${originalFileName}" page ${singlePage}: ${errObj.message}`
            );
          };

          const allBatches: number[][] = [];
          for (let i = 0; i < remainingOcrPages.length; i += OCR_BATCH_SIZE) {
            allBatches.push(remainingOcrPages.slice(i, i + OCR_BATCH_SIZE));
          }

          const maxBatches = options?.maxOcrBatchesPerRun;
          const hasMoreBatchesAfterRun =
            typeof maxBatches === 'number' &&
            Number.isFinite(maxBatches) &&
            maxBatches > 0 &&
            allBatches.length > maxBatches;
          const batches = hasMoreBatchesAfterRun ? allBatches.slice(0, maxBatches) : allBatches;

          let nextBatchIdx = 0;
          const workerCount = Math.min(OCR_CONCURRENCY, batches.length);

          const runWorker = async () => {
            while (!fatalError) {
              const idx = nextBatchIdx++;
              if (idx >= batches.length) break;
              const batchPageNums = batches[idx];

              try {
                await processPageBatch(batchPageNums);
              } catch (batchErr: any) {
                const isAuthFatal =
                  batchErr instanceof AIServiceError &&
                  (batchErr.code === 'GEMINI_API_KEY_MISSING' || batchErr.code === 'GEMINI_API_KEY_INVALID');
                if (isAuthFatal && selectableTextChars < 100) {
                  fatalError = batchErr;
                  throw batchErr;
                }
                if (isAuthFatal) {
                  const errMsg = batchErr.message;
                  lastOcrError = batchErr;
                  for (const pNum of batchPageNums) {
                    pageOcrErrors.set(pNum, errMsg);
                  }
                  continue;
                }

                // Recover at page granularity so a failure on one page never drops successful sibling pages or aborts the book
                for (const singlePage of batchPageNums) {
                  if (ocrTextByPage.has(singlePage)) continue;
                  try {
                    await retrySinglePage(singlePage);
                  } catch (authErr: any) {
                    if (selectableTextChars < 100) {
                      fatalError = authErr;
                      throw authErr;
                    }
                    const errObj = authErr instanceof Error ? authErr : new Error(String(authErr));
                    lastOcrError = errObj;
                    pageOcrErrors.set(singlePage, errObj.message);
                  }
                }
              }

              completedOcrTargets += batchPageNums.length;
              if (onProgress) {
                const doneOcr = Math.min(totalLowDensity, alreadyDoneBeforeLoop + completedOcrTargets);
                const doneAllPages = Math.min(targetPageCount, (targetPageCount - totalLowDensity) + doneOcr);
                await onProgress({
                  processedPages: doneAllPages,
                  totalPages: targetPageCount,
                  status: 'OCR',
                  message: `Applied OCR to ${doneOcr} of ${totalLowDensity} scanned pages...`,
                });
              }
            }
          };

          const workers = Array.from({ length: workerCount }, () => runWorker());
          await Promise.all(workers);

          if (hasMoreBatchesAfterRun) {
            if (ocrTextByPage.size === 0 && selectableTextChars < 100 && lastOcrError instanceof AIServiceError) {
              throw lastOcrError;
            }
            const selectableCount = Math.max(0, targetPageCount - totalLowDensity);
            const processedOcrPages = Math.min(totalLowDensity, ocrTextByPage.size);
            const processedPages = Math.min(targetPageCount, selectableCount + processedOcrPages);
            return {
              completed: false,
              processedPages,
              totalPages: targetPageCount,
              processedOcrPages,
              totalOcrPages: totalLowDensity,
              message: `Completed OCR checkpoint (${processedOcrPages}/${totalLowDensity} scanned pages). Continuing next batch...`,
            };
          }
        }

        // Record any low-density page that neither returned OCR text nor an explicit error yet
        for (const p of lowDensityPages) {
          if (!ocrTextByPage.has(p.pageNumber) && !pageOcrErrors.has(p.pageNumber)) {
            pageOcrErrors.set(
              p.pageNumber,
              lastOcrError?.message || `OCR did not produce output for page ${p.pageNumber}.`
            );
          }
        }
      }

      const extractedPages: ExtractedPage[] = pagesList.map((p) => {
        const originalText = p.text || '';
        const recordedError = pageOcrErrors.get(p.pageNumber);

        if (ocrTextByPage.has(p.pageNumber)) {
          const ocrText = ocrTextByPage.get(p.pageNumber) || '';
          // Never replace successfully extracted text with empty OCR output
          if (!ocrText.trim() && originalText.trim().length > 0) {
            return {
              pageNumber: p.pageNumber,
              rawText: originalText,
              charCount: originalText.length,
              extractionMethod: 'text',
            };
          }
          return {
            pageNumber: p.pageNumber,
            rawText: ocrText,
            charCount: ocrText.length,
            extractionMethod: 'ocr',
          };
        }

        if (recordedError) {
          if (originalText.trim().length > 0) {
            return {
              pageNumber: p.pageNumber,
              rawText: originalText,
              charCount: originalText.length,
              extractionMethod: 'text',
              ocrError: recordedError,
            };
          }
          return {
            pageNumber: p.pageNumber,
            rawText: '',
            charCount: 0,
            extractionMethod: 'ocr',
            unreadable: true,
            ocrError: recordedError,
          };
        }

        return {
          pageNumber: p.pageNumber,
          rawText: originalText,
          charCount: originalText.length,
          extractionMethod: 'text',
        };
      });

      const meaningfulChars = extractedPages.reduce(
        (sum, p) => sum + (p.rawText.match(/[a-zA-Z0-9]/g) || []).length,
        0
      );
      if (meaningfulChars < 25) {
        if (lastOcrError instanceof AIServiceError) {
          throw lastOcrError;
        }
        throw new Error(
          lastOcrError?.message ||
            `Could not extract readable text from "${originalFileName}". The PDF appears blank, image-only without legible text, or encrypted.`
        );
      }

      return { completed: true, pages: extractedPages };
    } finally {
      if (parser && typeof parser.destroy === 'function') {
        try {
          await parser.destroy();
        } catch {}
      }
    }
  }
}

export const pdfExtractor = new PDFExtractor();
