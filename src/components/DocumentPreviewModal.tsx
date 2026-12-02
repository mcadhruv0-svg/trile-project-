import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  FileText,
  CheckCircle2,
  Loader2,
  Download,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  BookOpen,
} from 'lucide-react';
import { DocumentChunk, DocumentItem } from '../types';
import { apiService } from '../services/apiService';

interface DocumentPreviewModalProps {
  isOpen: boolean;
  document: DocumentItem | null;
  targetPage?: number;
  targetSnippet?: string;
  onClose: () => void;
}

/**
 * Finds the best phrase(s) from targetSnippet inside chunkText and splits chunkText
 * into safe React segments so matching excerpts are highlighted without raw HTML injection.
 */
function buildHighlightedSegments(
  chunkText: string,
  targetSnippet?: string
): { parts: Array<{ text: string; highlighted: boolean }>; hasMatch: boolean } {
  if (!chunkText) return { parts: [{ text: '', highlighted: false }], hasMatch: false };
  const rawSnippet = (targetSnippet || '')
    .replace(/\.\.\.$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (rawSnippet.length < 12) {
    return { parts: [{ text: chunkText, highlighted: false }], hasMatch: false };
  }

  // Try progressively shorter contiguous anchor phrases if exact snippet has minor whitespace diffs
  const normalizedChunkLower = chunkText.toLowerCase();
  const candidates: string[] = [];
  const words = rawSnippet.split(/\s+/).filter(Boolean);
  if (words.length >= 4) {
    candidates.push(words.slice(0, Math.min(12, words.length)).join(' '));
    candidates.push(words.slice(0, Math.min(6, words.length)).join(' '));
    if (words.length >= 8) {
      candidates.push(words.slice(Math.floor(words.length / 2), Math.floor(words.length / 2) + 6).join(' '));
    }
  } else {
    candidates.push(rawSnippet);
  }

  for (const cand of candidates) {
    const escaped = cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const regex = new RegExp(`(${escaped})`, 'i');
    const match = regex.exec(chunkText);
    if (match && match.index !== undefined && match[0].length >= 10) {
      const start = match.index;
      const end = start + match[0].length;
      const parts: Array<{ text: string; highlighted: boolean }> = [];
      if (start > 0) parts.push({ text: chunkText.slice(0, start), highlighted: false });
      parts.push({ text: chunkText.slice(start, end), highlighted: true });
      if (end < chunkText.length) parts.push({ text: chunkText.slice(end), highlighted: false });
      return { parts, hasMatch: true };
    }
  }

  // Fallback: single-line exact substring check
  const firstClause = rawSnippet.slice(0, 48).toLowerCase();
  const idx = normalizedChunkLower.indexOf(firstClause);
  if (idx !== -1) {
    return {
      parts: [
        ...(idx > 0 ? [{ text: chunkText.slice(0, idx), highlighted: false }] : []),
        { text: chunkText.slice(idx, idx + firstClause.length), highlighted: true },
        ...(idx + firstClause.length < chunkText.length
          ? [{ text: chunkText.slice(idx + firstClause.length), highlighted: false }]
          : []),
      ],
      hasMatch: true,
    };
  }

  return { parts: [{ text: chunkText, highlighted: false }], hasMatch: false };
}

export const DocumentPreviewModal: React.FC<DocumentPreviewModalProps> = ({
  isOpen,
  document,
  targetPage,
  targetSnippet,
  onClose,
}) => {
  const [chunks, setChunks] = useState<DocumentChunk[]>([]);
  const [isLoadingChunks, setIsLoadingChunks] = useState<boolean>(false);
  const [selectedChunkIdx, setSelectedChunkIdx] = useState<number>(0);
  const [pageJumpInput, setPageJumpInput] = useState<string>('');
  const [pageMatchError, setPageMatchError] = useState<string | null>(null);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const markRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen || !document) return;
    let active = true;
    setDownloadError(null);
    setPageMatchError(null);
    setIsLoadingChunks(true);
    setPageJumpInput(
      typeof targetPage === 'number' && targetPage > 0 ? String(targetPage) : '1'
    );

    apiService
      .fetchDocumentChunks(document.id)
      .then((data) => {
        if (!active) return;
        setChunks(data);

        if (typeof targetPage === 'number' && targetPage > 0) {
          // Prefer a chunk overlapping targetPage that also matches targetSnippet if multiple share the page
          const matchingIndices: number[] = [];
          data.forEach((chunk, idx) => {
            if (chunk.pageStart <= targetPage && chunk.pageEnd >= targetPage) {
              matchingIndices.push(idx);
            }
          });

          if (matchingIndices.length > 0) {
            let bestIdx = matchingIndices[0];
            if (targetSnippet && matchingIndices.length > 1) {
              const snippetProbe = targetSnippet
                .replace(/\.\.\.$/, '')
                .trim()
                .slice(0, 40)
                .toLowerCase();
              if (snippetProbe.length >= 10) {
                const snippetHit = matchingIndices.find((idx) =>
                  (data[idx].text || '').toLowerCase().includes(snippetProbe)
                );
                if (snippetHit !== undefined) {
                  bestIdx = snippetHit;
                }
              }
            }
            setSelectedChunkIdx(bestIdx);
            setPageMatchError(null);
          } else {
            setSelectedChunkIdx(-1);
            setPageMatchError(
              `No indexed passage was found covering Page ${targetPage} in "${document.name}".`
            );
          }
        } else {
          setSelectedChunkIdx(0);
          setPageMatchError(null);
        }
      })
      .catch((err) => {
        console.warn('Could not fetch document sections:', err);
      })
      .finally(() => {
        if (active) {
          setIsLoadingChunks(false);
        }
      });

    return () => {
      active = false;
    };
  }, [isOpen, document, targetPage, targetSnippet]);

  const currentChunk = selectedChunkIdx >= 0 ? chunks[selectedChunkIdx] : undefined;

  const sectionOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ label: string; chunkIdx: number; pageStart: number }> = [];
    chunks.forEach((c, idx) => {
      const label = (c.heading && c.heading.trim()) || (c.section && c.section.trim()) || '';
      if (!label) return;
      const key = label.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ label, chunkIdx: idx, pageStart: c.pageStart });
      }
    });
    return list;
  }, [chunks]);

  const highlightedText = useMemo(() => {
    if (!currentChunk) return { parts: [], hasMatch: false };
    const shouldHighlight =
      Boolean(targetSnippet) &&
      (typeof targetPage !== 'number' ||
        (currentChunk.pageStart <= targetPage && currentChunk.pageEnd >= targetPage));
    return buildHighlightedSegments(
      currentChunk.text,
      shouldHighlight ? targetSnippet : undefined
    );
  }, [currentChunk, targetPage, targetSnippet]);

  useEffect(() => {
    if (highlightedText.hasMatch && markRef.current) {
      markRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [selectedChunkIdx, highlightedText.hasMatch]);

  const handleJumpToPage = (rawPage: string) => {
    const parsed = parseInt(rawPage.trim(), 10);
    if (Number.isNaN(parsed) || parsed < 1) return;
    if (chunks.length === 0) return;

    const exactIdx = chunks.findIndex(
      (c) => c.pageStart <= parsed && c.pageEnd >= parsed
    );
    if (exactIdx !== -1) {
      setSelectedChunkIdx(exactIdx);
      setPageMatchError(null);
      return;
    }

    // If beyond totalPages or on an empty/gap page, find nearest or notify honestly
    if (parsed > document!.pages) {
      setPageMatchError(
        `"${document!.name}" has ${document!.pages} page${document!.pages === 1 ? '' : 's'}. Enter a page between 1 and ${document!.pages}.`
      );
      return;
    }

    const nearestIdx = chunks.findIndex((c) => c.pageStart >= parsed);
    if (nearestIdx !== -1) {
      setSelectedChunkIdx(nearestIdx);
      setPageMatchError(
        `Page ${parsed} had no extractable text; showing the next indexed passage on Page ${chunks[nearestIdx].pageStart}.`
      );
    } else {
      setSelectedChunkIdx(chunks.length - 1);
      setPageMatchError(
        `Page ${parsed} had no extractable text; showing the nearest passage on Page ${chunks[chunks.length - 1].pageStart}.`
      );
    }
  };

  if (!isOpen || !document) return null;

  const isOnCitedPage =
    typeof targetPage === 'number' &&
    currentChunk &&
    currentChunk.pageStart <= targetPage &&
    currentChunk.pageEnd >= targetPage;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
      <div className="relative bg-white dark:bg-[#0F172A] rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl border border-slate-200 dark:border-slate-800 animate-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 rounded-t-2xl flex items-center justify-between">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-blue-100 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <FileText className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 truncate">
                {document.name}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {document.pages} Pages • {document.size}
                {typeof targetPage === 'number' && targetPage > 0 ? ` • Cited Page ${targetPage}` : ''}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close preview"
            className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Document Summary Strip */}
          <div className="p-3 rounded-xl bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-emerald-900 dark:text-emerald-200 font-semibold">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>Ready for source lookup & page citations</span>
            </div>
            <span className="text-[11px] text-emerald-800 dark:text-emerald-300 font-medium">
              {document.pages} {document.pages === 1 ? 'page' : 'pages'}
              {document.metrics?.ocrPagesCount
                ? ` • ${document.metrics.ocrPagesCount} OCR scanned`
                : ''}
            </span>
          </div>

          {/* Highlighted Citation Excerpt Callout */}
          {targetSnippet && isOnCitedPage && (
            <div className="p-3 rounded-xl bg-amber-50/90 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 space-y-1">
              <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800 dark:text-amber-300">
                Cited Supporting Excerpt (Page {targetPage})
              </p>
              <p className="text-[11.5px] text-amber-950 dark:text-amber-100 italic leading-relaxed">
                "{targetSnippet}"
              </p>
            </div>
          )}

          {/* Scalable Document Reader Controls */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap bg-slate-50 dark:bg-slate-900/60 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800">
              {/* Prev / Next Passage */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={chunks.length === 0 || selectedChunkIdx <= 0}
                  onClick={() => {
                    const nextIdx = Math.max(0, selectedChunkIdx - 1);
                    setSelectedChunkIdx(nextIdx);
                    setPageJumpInput(String(chunks[nextIdx]?.pageStart || 1));
                    setPageMatchError(null);
                  }}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                  title="Previous passage"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 px-1.5 tabular-nums">
                  {chunks.length > 0 && selectedChunkIdx >= 0
                    ? `Passage ${selectedChunkIdx + 1} of ${chunks.length}`
                    : chunks.length > 0
                    ? `${chunks.length} passages`
                    : 'No passages'}
                </span>
                <button
                  type="button"
                  disabled={chunks.length === 0 || selectedChunkIdx >= chunks.length - 1}
                  onClick={() => {
                    const nextIdx = Math.min(chunks.length - 1, Math.max(0, selectedChunkIdx + 1));
                    setSelectedChunkIdx(nextIdx);
                    setPageJumpInput(String(chunks[nextIdx]?.pageStart || 1));
                    setPageMatchError(null);
                  }}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                  title="Next passage"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Jump to Page */}
              {chunks.length > 0 && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleJumpToPage(pageJumpInput);
                  }}
                  className="flex items-center gap-1.5"
                >
                  <label
                    htmlFor="doc-preview-page-jump"
                    className="text-[11px] font-medium text-slate-500 dark:text-slate-400"
                  >
                    Page
                  </label>
                  <input
                    id="doc-preview-page-jump"
                    type="number"
                    min={1}
                    max={Math.max(1, document.pages)}
                    value={pageJumpInput}
                    onChange={(e) => setPageJumpInput(e.target.value)}
                    className="w-16 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-[11px] font-medium focus:outline-none focus:border-blue-500"
                  />
                  <button
                    type="submit"
                    className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold cursor-pointer"
                  >
                    Go
                  </button>
                </form>
              )}
            </div>

            {/* Section Selector for multi-section/large PDFs */}
            {sectionOptions.length > 1 && (
              <div className="flex items-center gap-2">
                <BookOpen className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                <select
                  aria-label="Jump to section"
                  value={
                    currentChunk
                      ? sectionOptions.find((s) => {
                          const label =
                            (currentChunk.heading && currentChunk.heading.trim()) ||
                            (currentChunk.section && currentChunk.section.trim()) ||
                            '';
                          return s.label.toLowerCase() === label.toLowerCase();
                        })?.chunkIdx ?? ''
                      : ''
                  }
                  onChange={(e) => {
                    const idx = parseInt(e.target.value, 10);
                    if (!Number.isNaN(idx) && chunks[idx]) {
                      setSelectedChunkIdx(idx);
                      setPageJumpInput(String(chunks[idx].pageStart));
                      setPageMatchError(null);
                    }
                  }}
                  className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-medium focus:outline-none focus:border-blue-500"
                >
                  <option value="" disabled>
                    Jump to section or heading...
                  </option>
                  {sectionOptions.map((sec) => (
                    <option key={`${sec.chunkIdx}-${sec.label}`} value={sec.chunkIdx}>
                      {sec.label} (p. {sec.pageStart})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {pageMatchError && (
              <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-xl p-3 flex items-start gap-2.5 text-amber-900 dark:text-amber-200">
                <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1 flex-1">
                  <p className="font-semibold">Page notice</p>
                  <p className="text-[11px] text-amber-800 dark:text-amber-300 leading-relaxed">
                    {pageMatchError}
                  </p>
                </div>
              </div>
            )}

            {isLoadingChunks ? (
              <div className="flex items-center justify-center p-8 bg-slate-50 dark:bg-slate-900/50 rounded-xl border border-slate-200 dark:border-slate-800">
                <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
                <span className="ml-2 text-slate-500 dark:text-slate-400">
                  Loading document content...
                </span>
              </div>
            ) : currentChunk ? (
              <div className="bg-slate-50 dark:bg-slate-900/50 rounded-xl p-3.5 border border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 pb-1.5 border-b border-slate-200 dark:border-slate-800">
                  <span className="font-semibold text-slate-800 dark:text-slate-100">
                    {currentChunk.pageStart === currentChunk.pageEnd
                      ? `Page ${currentChunk.pageStart}`
                      : `Pages ${currentChunk.pageStart}–${currentChunk.pageEnd}`}
                  </span>
                  <span className="text-slate-500 dark:text-slate-400 font-medium">
                    {currentChunk.extractionMethod === 'ocr' ? 'OCR Extracted' : 'Text Extracted'}
                  </span>
                </div>
                {(currentChunk.section || currentChunk.heading) && (
                  <div className="space-y-0.5 text-[11px]">
                    {currentChunk.section && (
                      <p className="font-semibold text-blue-700 dark:text-blue-400">
                        Section: {currentChunk.section}
                      </p>
                    )}
                    {currentChunk.heading && currentChunk.heading !== currentChunk.section && (
                      <p className="font-medium text-slate-700 dark:text-slate-300">
                        Heading: {currentChunk.heading}
                      </p>
                    )}
                  </div>
                )}
                <div className="bg-white dark:bg-[#0B1120] p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 text-[12px] text-slate-700 dark:text-slate-200 whitespace-pre-wrap max-h-64 overflow-y-auto leading-relaxed">
                  {highlightedText.parts.map((part, idx) =>
                    part.highlighted ? (
                      <mark
                        key={idx}
                        ref={(el) => {
                          if (!markRef.current) markRef.current = el;
                        }}
                        className="bg-amber-200/85 dark:bg-amber-500/35 text-slate-900 dark:text-amber-100 px-0.5 rounded-xs font-medium"
                      >
                        {part.text}
                      </mark>
                    ) : (
                      <React.Fragment key={idx}>{part.text}</React.Fragment>
                    )
                  )}
                </div>
              </div>
            ) : !pageMatchError ? (
              <div className="bg-slate-50 dark:bg-slate-900/50 rounded-xl p-3.5 border border-slate-200 dark:border-slate-800">
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed bg-white dark:bg-[#0B1120] p-3 rounded-lg border border-slate-200 dark:border-slate-800 text-[11px]">
                  {document.previewSnippet || 'No document text is available for preview.'}
                </p>
              </div>
            ) : null}
          </div>
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 rounded-b-2xl flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            {downloadError && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400 font-medium truncate">
                {downloadError}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isDownloading}
              onClick={async () => {
                setIsDownloading(true);
                setDownloadError(null);
                try {
                  const res = await apiService.getDocumentDownloadUrl(document.id);
                  const anchor = window.document.createElement('a');
                  anchor.href = res.url;
                  anchor.download = res.fileName || document.name;
                  anchor.rel = 'noopener noreferrer';
                  window.document.body.appendChild(anchor);
                  anchor.click();
                  window.document.body.removeChild(anchor);
                } catch (err: any) {
                  setDownloadError(err?.message || 'Unable to generate secure download link.');
                } finally {
                  setIsDownloading(false);
                }
              }}
              className="px-3.5 py-2 text-xs font-semibold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 hover:bg-blue-100 dark:hover:bg-blue-900/60 border border-blue-200 dark:border-blue-800 rounded-lg transition-colors flex items-center gap-1.5 disabled:opacity-60"
            >
              {isDownloading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              <span>{isDownloading ? 'Preparing Link...' : 'Download Original'}</span>
            </button>
            <button
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg transition-colors"
            >
              Close Preview
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
