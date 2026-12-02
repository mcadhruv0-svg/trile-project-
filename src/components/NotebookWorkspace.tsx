import React, { useState, useRef, useEffect } from 'react';
import {
  BookOpen,
  UploadCloud,
  FileText,
  Trash2,
  Send,
  Sparkles,
  Bot,
  User,
  Copy,
  Check,
  HelpCircle,
  FileSpreadsheet,
  Award,
  BarChart3,
  CheckCircle2,
  Loader2,
  ExternalLink,
  Info,
  Layers,
  Search,
  BookMarked,
  Eye,
  Plus,
  ArrowLeft,
  RotateCcw,
  AlertCircle,
  RefreshCw,
  Bookmark,
  Pencil,
} from 'lucide-react';
import { Notebook, DocumentItem, ChatMessage, SourceReference, QuestionSetRecord } from '../types';
import { apiService, isQuestionSetExamEligible } from '../services/apiService';
import Markdown from 'react-markdown';

interface NotebookWorkspaceProps {
  notebook: Notebook;
  onOpenUploadModal: () => void;
  onOpenSmartNotes: () => void;
  onOpenQuestionGen: () => void;
  onOpenSavedQuestionSet?: (setItem: QuestionSetRecord) => void;
  onStartExamFromSavedSet?: (setItem: QuestionSetRecord) => void;
  questionSetsRefreshKey?: number;
  onQuestionSetsChanged?: () => void;
  onDocumentProcessingSettled?: () => void;
  onChatActivityChanged?: () => void;
  onStartExam: () => void;
  onOpenAnalytics: () => void;
  onDeleteDocument: (docId: string) => void;
  onPreviewDocument: (doc: DocumentItem, targetPage?: number, targetSnippet?: string) => void;
  onRefreshNotebooks?: () => void;
  onShowToast: (msg: string, type?: 'success' | 'info' | 'error') => void;
  onDeleteNotebook?: (notebookId: string) => void;
  onBackToNotebooks?: () => void;
}

interface ResolvedInlineCitation {
  doc: DocumentItem;
  page: number;
  snippet?: string;
}

const normalizeDocLabel = (name: string): string =>
  (name || '').trim().replace(/\s+/g, ' ').toLowerCase();

const normalizeDocStem = (name: string): string =>
  normalizeDocLabel(name)
    .replace(/\.(?:pdf|docx?|txt|md|png|jpe?g|webp)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function matchDocumentFromLabel(rawDoc: string, docs: DocumentItem[]): DocumentItem | undefined {
  const exact = normalizeDocLabel(rawDoc);
  const byExact = docs.find((d) => normalizeDocLabel(d.name) === exact);
  if (byExact) return byExact;

  const stem = normalizeDocStem(rawDoc);
  if (stem.length < 3) return undefined;
  const stemMatches = docs.filter((d) => normalizeDocStem(d.name) === stem);
  return stemMatches.length === 1 ? stemMatches[0] : undefined;
}

function prepareInlineCitationMarkdown(
  rawText: string,
  docs: DocumentItem[],
  sourceReferences?: SourceReference[]
): { markdown: string; inlineCitations: ResolvedInlineCitation[] } {
  const inlineCitations: ResolvedInlineCitation[] = [];
  if (!rawText || docs.length === 0) {
    return { markdown: rawText || '', inlineCitations };
  }

  const citeRegex =
    /\[([^\]\n,;]+?),\s*(?:Pages?\s*|pp?\.\s*)?(\d+)(?:\s*[-–—]\s*(\d+))?\](?!\()/gi;

  const markdown = rawText.replace(citeRegex, (fullMatch, rawDoc, rawP1, rawP2) => {
    const p1 = parseInt(rawP1, 10);
    const p2 = rawP2 ? parseInt(rawP2, 10) : p1;
    if (Number.isNaN(p1) || p1 < 1) return fullMatch;

    const matchedSrc = (sourceReferences || []).find((s) => {
      const sameDoc =
        normalizeDocLabel(s.docName) === normalizeDocLabel(rawDoc) ||
        normalizeDocStem(s.docName) === normalizeDocStem(rawDoc);
      if (!sameDoc) return false;
      const sStart = s.page;
      const sEnd = s.pageEnd && s.pageEnd >= s.page ? s.pageEnd : s.page;
      return Math.min(p1, p2) <= sEnd && sStart <= Math.max(p1, p2);
    });

    const doc = matchedSrc?.documentId
      ? docs.find((d) => d.id === matchedSrc.documentId) || matchDocumentFromLabel(rawDoc, docs)
      : matchDocumentFromLabel(rawDoc, docs);

    if (!doc) return fullMatch;

    const idx = inlineCitations.length;
    inlineCitations.push({
      doc,
      page: p1,
      snippet: matchedSrc?.snippet,
    });
    return `[${fullMatch}](#studyai-cite-${idx})`;
  });

  return { markdown, inlineCitations };
}

export const NotebookWorkspace: React.FC<NotebookWorkspaceProps> = ({
  notebook,
  onOpenUploadModal,
  onOpenSmartNotes,
  onOpenQuestionGen,
  onOpenSavedQuestionSet,
  onStartExamFromSavedSet,
  questionSetsRefreshKey = 0,
  onQuestionSetsChanged,
  onDocumentProcessingSettled,
  onChatActivityChanged,
  onStartExam,
  onOpenAnalytics,
  onDeleteDocument,
  onPreviewDocument,
  onRefreshNotebooks,
  onShowToast,
  onDeleteNotebook,
  onBackToNotebooks,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    apiService.getChatMessages(notebook.id)
  );
  const [inputValue, setInputValue] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [retryingDocId, setRetryingDocId] = useState<string | null>(null);
  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<{
    message: string;
    retryable: boolean;
    failedQuery: string;
    historyBeforeUserMsg: ChatMessage[];
    minAiCreatedAtMs: number;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [answerScope, setAnswerScope] = useState<'auto' | 'sources' | 'general'>('auto');
  const [savedQuestionSets, setSavedQuestionSets] = useState<QuestionSetRecord[]>([]);
  const [isLoadingSavedSets, setIsLoadingSavedSets] = useState<boolean>(false);
  const [savedSetsError, setSavedSetsError] = useState<string | null>(null);
  const [renamingSetId, setRenamingSetId] = useState<string | null>(null);
  const [renameTitleInput, setRenameTitleInput] = useState<string>('');
  const [confirmDeleteSetId, setConfirmDeleteSetId] = useState<string | null>(null);
  const [mutatingSetId, setMutatingSetId] = useState<string | null>(null);

  const chatBottomRef = useRef<HTMLDivElement>(null);
  const activeNotebookIdRef = useRef<string>(notebook.id);
  const isSubmittingRef = useRef<boolean>(false);
  const prevDocStatusSnapshotRef = useRef<{ notebookId: string; statuses: Map<string, string> }>({
    notebookId: notebook.id,
    statuses: new Map(notebook.documents.map((d) => [d.id, d.status])),
  });

  activeNotebookIdRef.current = notebook.id;

  const loadSavedSetsForNotebook = async (targetNotebookId: string) => {
    setIsLoadingSavedSets(true);
    setSavedSetsError(null);
    try {
      const sets = await apiService.fetchQuestionSets(targetNotebookId);
      if (activeNotebookIdRef.current !== targetNotebookId) return;
      setSavedQuestionSets(sets);
    } catch (err: any) {
      if (activeNotebookIdRef.current !== targetNotebookId) return;
      setSavedSetsError(err?.message || 'Unable to load saved question sets.');
    } finally {
      if (activeNotebookIdRef.current === targetNotebookId) {
        setIsLoadingSavedSets(false);
      }
    }
  };

  const createUniqueMessageId = (prefix: 'msg_u' | 'msg_ai') =>
    `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const loadHistoryForNotebook = async (targetNotebookId: string) => {
    const cached = apiService.getChatMessages(targetNotebookId);
    setMessages(cached);
    setHistoryError(null);
    setIsLoadingHistory(cached.length === 0);

    try {
      const serverMessages = await apiService.fetchChatMessages(targetNotebookId);
      if (activeNotebookIdRef.current !== targetNotebookId) return;
      setMessages((current) => {
        const unsavedLocal = current.filter(
          (m) =>
            m.notebookId === targetNotebookId &&
            m.persistenceStatus === 'failed' &&
            !serverMessages.some((sm) => sm.id === m.id)
        );
        if (unsavedLocal.length === 0) return serverMessages;
        return [...serverMessages, ...unsavedLocal].sort((a, b) => {
          const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
          const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
          if (ta && tb && ta !== tb) return ta - tb;
          return (a.id || '').localeCompare(b.id || '');
        });
      });
    } catch (err: any) {
      if (activeNotebookIdRef.current !== targetNotebookId) return;
      setHistoryError(err?.message || 'Unable to load conversation history.');
    } finally {
      if (activeNotebookIdRef.current === targetNotebookId) {
        setIsLoadingHistory(false);
      }
    }
  };

  // Sync messages and saved question sets from PostgreSQL backend when notebook changes
  useEffect(() => {
    activeNotebookIdRef.current = notebook.id;
    isSubmittingRef.current = false;
    setIsTyping(false);
    setChatError(null);
    setRetryingMessageId(null);
    setSavedQuestionSets([]);
    setRenamingSetId(null);
    setConfirmDeleteSetId(null);
    loadHistoryForNotebook(notebook.id);
    loadSavedSetsForNotebook(notebook.id);
  }, [notebook.id]);

  useEffect(() => {
    if (questionSetsRefreshKey > 0) {
      loadSavedSetsForNotebook(notebook.id);
    }
  }, [questionSetsRefreshKey]);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping, chatError]);

  const hasReadyDocs = notebook.documents.some(
    (d) => d.status === 'COMPLETED' || d.status === 'ready'
  );

  const hasInProgressDocs = notebook.documents.some(
    (d) =>
      d.status !== 'COMPLETED' &&
      d.status !== 'ready' &&
      d.status !== 'FAILED' &&
      d.status !== 'error'
  );

  useEffect(() => {
    const prev = prevDocStatusSnapshotRef.current;
    if (prev.notebookId === notebook.id) {
      let settled = false;
      for (const d of notebook.documents) {
        const oldStatus = prev.statuses.get(d.id);
        const wasInProgress =
          oldStatus !== undefined &&
          oldStatus !== 'COMPLETED' &&
          oldStatus !== 'ready' &&
          oldStatus !== 'FAILED' &&
          oldStatus !== 'error';
        const isNowTerminal =
          d.status === 'COMPLETED' ||
          d.status === 'ready' ||
          d.status === 'FAILED' ||
          d.status === 'error';
        if (wasInProgress && isNowTerminal) {
          settled = true;
          break;
        }
      }
      if (settled) {
        onDocumentProcessingSettled?.();
      }
    }
    prevDocStatusSnapshotRef.current = {
      notebookId: notebook.id,
      statuses: new Map(notebook.documents.map((d) => [d.id, d.status])),
    };
  }, [notebook.id, notebook.documents]);

  useEffect(() => {
    if (!hasInProgressDocs) return;
    let active = true;
    const timer = setInterval(async () => {
      try {
        await apiService.refreshNotebooks();
        if (active) {
          onRefreshNotebooks?.();
        }
      } catch {
        // ignore transient refresh failure
      }
    }, 2000);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [hasInProgressDocs, notebook.id]);

  const persistMessageForNotebook = async (
    targetNotebookId: string,
    msg: ChatMessage
  ): Promise<boolean> => {
    try {
      const saved = await apiService.persistChatMessage(targetNotebookId, msg);
      if (activeNotebookIdRef.current === targetNotebookId) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? { ...m, ...saved, persistenceStatus: 'saved', persistenceError: undefined }
              : m
          )
        );
      }
      onChatActivityChanged?.();
      return true;
    } catch (saveErr: any) {
      console.warn('Could not persist chat message:', saveErr);
      if (activeNotebookIdRef.current === targetNotebookId) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? {
                  ...m,
                  persistenceStatus: 'failed',
                  persistenceError: saveErr?.message || 'Message could not be saved.',
                }
              : m
          )
        );
      }
      return false;
    }
  };

  const handleRetryPersistMessage = async (msg: ChatMessage) => {
    if (retryingMessageId) return;
    setRetryingMessageId(msg.id);
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msg.id ? { ...m, persistenceStatus: 'saving', persistenceError: undefined } : m
      )
    );
    const ok = await persistMessageForNotebook(notebook.id, msg);
    if (activeNotebookIdRef.current === notebook.id) {
      setRetryingMessageId(null);
      if (!ok) {
        onShowToast('Still unable to save message. Please try again.', 'error');
      }
    }
  };

  const handleClearChat = async () => {
    try {
      await apiService.clearChatMessages(notebook.id);
      setMessages([]);
      setChatError(null);
      setHistoryError(null);
      onChatActivityChanged?.();
      if (typeof onShowToast === 'function') {
        onShowToast('Chat conversation cleared', 'info');
      }
    } catch (err: any) {
      if (typeof onShowToast === 'function') {
        onShowToast(err?.message || 'Failed to clear chat conversation', 'error');
      }
    }
  };

  const executeQuery = async (
    trimmedQuery: string,
    targetNotebookId: string,
    historyBeforeUserMsg: ChatMessage[],
    minAiCreatedAtMs: number
  ) => {
    if (activeNotebookIdRef.current !== targetNotebookId) return;
    setIsTyping(true);
    setChatError(null);

    try {
      // Build prior conversation history excluding the current prompt so user turns are never duplicated
      const conversationHistory = historyBeforeUserMsg
        .filter((m) => typeof m.text === 'string' && m.text.trim().length > 0)
        .slice(-12)
        .map((m) => ({
          role: m.sender === 'ai' ? ('assistant' as const) : ('user' as const),
          content: m.text || '',
        }));

      const ragResult = await apiService.sendRAGQuery(
        targetNotebookId,
        trimmedQuery,
        undefined,
        conversationHistory,
        answerScope
      );

      if (activeNotebookIdRef.current !== targetNotebookId) return;

      const aiCreatedAtMs = Math.max(Date.now(), minAiCreatedAtMs + 1);
      const aiMsg: ChatMessage = {
        id: createUniqueMessageId('msg_ai'),
        notebookId: targetNotebookId,
        sender: 'ai',
        text: ragResult.answer,
        timestamp: new Date(aiCreatedAtMs).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        }),
        createdAt: new Date(aiCreatedAtMs).toISOString(),
        isGrounded: ragResult.isGrounded,
        sourceReferences: ragResult.sources,
        retrievalScore: ragResult.retrievalScore,
        insufficientInfo: ragResult.insufficientInfo,
        answerMode: ragResult.answerMode,
        persistenceStatus: 'saving',
      };

      setMessages((prev) => [...prev, aiMsg]);
      await persistMessageForNotebook(targetNotebookId, aiMsg);
    } catch (err: any) {
      console.error('Error in sendRAGQuery:', err);
      if (activeNotebookIdRef.current !== targetNotebookId) return;
      setChatError({
        message: err?.message || 'Unable to generate an AI response right now. Please try again.',
        retryable: err?.retryable !== false,
        failedQuery: trimmedQuery,
        historyBeforeUserMsg,
        minAiCreatedAtMs,
      });
    } finally {
      if (activeNotebookIdRef.current === targetNotebookId) {
        setIsTyping(false);
      }
    }
  };

  const handleSendMessage = async (textToSend?: string) => {
    const query = typeof textToSend === 'string' ? textToSend : inputValue;
    if (!query || !query.trim() || isTyping || isSubmittingRef.current) return;

    isSubmittingRef.current = true;
    const targetNotebookId = notebook.id;
    const trimmedQuery = query.trim();
    const userCreatedAtMs = Date.now();
    const userCreatedAtIso = new Date(userCreatedAtMs).toISOString();
    const nowStr = new Date(userCreatedAtMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });

    const userMsg: ChatMessage = {
      id: createUniqueMessageId('msg_u'),
      notebookId: targetNotebookId,
      sender: 'user',
      text: trimmedQuery,
      timestamp: nowStr,
      createdAt: userCreatedAtIso,
      persistenceStatus: 'saving',
    };

    const historyBeforeUserMsg = [...messages];
    setInputValue('');
    setChatError(null);
    setMessages((prev) => [...prev, userMsg]);

    try {
      await persistMessageForNotebook(targetNotebookId, userMsg);
      if (activeNotebookIdRef.current !== targetNotebookId) return;
      await executeQuery(
        trimmedQuery,
        targetNotebookId,
        historyBeforeUserMsg,
        userCreatedAtMs
      );
    } finally {
      if (activeNotebookIdRef.current === targetNotebookId) {
        isSubmittingRef.current = false;
      }
    }
  };

  const handleRetryLastQuery = async () => {
    if (!chatError || isTyping || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    const targetNotebookId = notebook.id;
    try {
      await executeQuery(
        chatError.failedQuery,
        targetNotebookId,
        chatError.historyBeforeUserMsg,
        chatError.minAiCreatedAtMs
      );
    } finally {
      if (activeNotebookIdRef.current === targetNotebookId) {
        isSubmittingRef.current = false;
      }
    }
  };

  const handleCopyText = (id: string, text: string) => {
    try {
      if (navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(text).catch(() => {});
      }
    } catch {
      // Ignore clipboard restrictions in iframe
    }
    setCopiedId(id);
    if (typeof onShowToast === 'function') {
      onShowToast('Response copied to clipboard', 'info');
    }
    setTimeout(() => setCopiedId(null), 2000);
  };

  return (
    <div className="min-h-[calc(100vh-64px)] lg:h-[calc(100vh-64px)] flex flex-col bg-[#F8FAFC] overflow-y-auto lg:overflow-hidden font-sans text-[#0F172A]">
      {/* Workspace 3-Column Grid */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-0 lg:overflow-hidden divide-y lg:divide-y-0 lg:divide-x divide-[#E2E8F0]">
        {/* ============================================================
            LEFT PANEL: Sources (Col 3 on lg)
        ============================================================ */}
        <aside className="lg:col-span-3 bg-white flex flex-col lg:h-full lg:overflow-hidden">
          {/* Header */}
          <div className="p-4 border-b border-[#E2E8F0] flex items-center justify-between shrink-0">
            <div className="min-w-0 pr-2">
              {onBackToNotebooks && (
                <button
                  type="button"
                  onClick={onBackToNotebooks}
                  className="flex items-center gap-1 text-[11px] font-semibold text-[#2563EB] hover:text-[#1E3A8A] mb-1 transition-colors group cursor-pointer"
                >
                  <ArrowLeft className="w-3 h-3 transition-transform group-hover:-translate-x-0.5" />
                  <span>My Notebooks</span>
                </button>
              )}
              <h3 className="text-xs font-bold uppercase tracking-widest text-[#64748B]">Sources</h3>
              <p className="text-xs font-bold text-[#0F172A] truncate" title={notebook.title}>
                {notebook.title}
              </p>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={onOpenUploadModal}
                className="text-[#2563EB] hover:text-[#1E3A8A] p-1.5 rounded-md hover:bg-[#F1F5F9] transition-colors"
                title="Add course resource (Word, PDF, Notes)"
              >
                <Plus className="w-4 h-4" />
              </button>
              {onDeleteNotebook && (
                <button
                  onClick={() => onDeleteNotebook(notebook.id)}
                  className="text-slate-400 hover:text-rose-600 p-1.5 rounded-md hover:bg-rose-50 transition-colors"
                  title={`Delete ${notebook.title}`}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {/* Document List */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {notebook.documents.length === 0 ? (
              <div
                onClick={onOpenUploadModal}
                className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-[#E2E8F0] hover:border-[#2563EB] py-8 px-4 cursor-pointer bg-[#F8FAFC]/50 hover:bg-[#F8FAFC] transition-colors text-center"
              >
                <UploadCloud className="w-7 h-7 text-[#64748B] mb-2" />
                <p className="text-xs font-semibold text-[#0F172A] mb-1">Upload syllabus, Word doc, or PDF</p>
                <p className="text-[10px] text-[#64748B]">Supports Word (.doc, .docx), PDF, handwritten notes, images & text</p>
              </div>
            ) : (
              <>
                {notebook.documents.map((doc) => {
                  const isFailed = doc.status === 'FAILED' || doc.status === 'error';
                  const isReady = doc.status === 'COMPLETED' || doc.status === 'ready';
                  const isRetrying = retryingDocId === doc.id;

                  return (
                    <div
                      key={doc.id}
                      className={`group relative flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-all ${
                        isFailed
                          ? 'border-rose-200 bg-rose-50/40 hover:border-rose-300'
                          : 'border-[#E2E8F0] bg-[#F8FAFC] hover:border-[#2563EB]'
                      }`}
                    >
                      <div className={`rounded bg-white p-1.5 shadow-xs shrink-0 ${isFailed ? 'text-rose-600' : 'text-[#2563EB]'}`}>
                        <FileText className="w-4 h-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-bold text-[#0F172A] truncate leading-tight">
                          {doc.name}
                        </p>
                        <div className="mt-1 flex items-center justify-between text-[10px]">
                          {isFailed ? (
                            <span className="text-rose-600 font-semibold">Processing failed</span>
                          ) : isReady ? (
                            <span className="text-[#16A34A] font-medium">Ready to query ✓</span>
                          ) : (
                            <span className="text-amber-600 font-medium flex items-center gap-1">
                              <Loader2 className="w-2.5 h-2.5 animate-spin" />
                              <span>
                                {doc.status}
                                {typeof doc.progress === 'number' ? ` (${doc.progress}%)` : ''}
                              </span>
                            </span>
                          )}
                          <span className="text-[#64748B]">
                            {!isReady && !isFailed && typeof doc.processedPages === 'number' && doc.processedPages > 0
                              ? `${doc.processedPages}/${doc.pages}p`
                              : `${doc.pages}p`}
                          </span>
                        </div>
                        {isFailed && doc.error && (
                          <p
                            className="mt-1 text-[10px] text-rose-700/90 line-clamp-2 leading-snug"
                            title={doc.error}
                          >
                            {doc.error}
                          </p>
                        )}
                        {(isFailed || (!isReady && !isFailed)) && (
                          <button
                            type="button"
                            disabled={isRetrying}
                            onClick={async (e) => {
                              e.stopPropagation();
                              setRetryingDocId(doc.id);
                              try {
                                await apiService.retryDocumentProcessing(doc.id, notebook.id);
                                onShowToast(`"${doc.name}" processed successfully`, 'success');
                              } catch (retryErr: any) {
                                onShowToast(retryErr?.message || 'Retry failed', 'error');
                              } finally {
                                onRefreshNotebooks?.();
                                onDocumentProcessingSettled?.();
                                setRetryingDocId(null);
                              }
                            }}
                            className={`mt-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold disabled:opacity-60 ${
                              isFailed
                                ? 'bg-rose-600 hover:bg-rose-700 text-white'
                                : 'bg-amber-100 hover:bg-amber-200 text-amber-800 border border-amber-300'
                            }`}
                          >
                            <RefreshCw className={`w-2.5 h-2.5 ${isRetrying ? 'animate-spin' : ''}`} />
                            <span>
                              {isRetrying
                                ? 'Retrying...'
                                : isFailed
                                ? 'Retry Indexing'
                                : 'Restart / Retry'}
                            </span>
                          </button>
                        )}
                        <div className="mt-2 pt-1 border-t border-[#E2E8F0]/60 flex items-center justify-between text-[10px] text-[#64748B]">
                          <span>{doc.size}</span>
                          <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenSmartNotes();
                              }}
                              title="Open Smart Summary for this PDF"
                              className="p-1 hover:text-emerald-600 rounded hover:bg-white transition-colors text-emerald-600"
                            >
                              <Sparkles className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onPreviewDocument(doc);
                              }}
                              title="Preview Chunks & Download"
                              className="p-1 hover:text-[#2563EB] rounded hover:bg-white transition-colors"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteDocument(doc.id);
                              }}
                              title="Remove Document"
                              className="p-1 hover:text-rose-600 rounded hover:bg-white transition-colors"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* Upload More Box */}
                <div
                  onClick={onOpenUploadModal}
                  className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-[#E2E8F0] hover:border-[#2563EB] py-4 cursor-pointer bg-white hover:bg-[#F8FAFC] transition-colors"
                >
                  <UploadCloud className="w-5 h-5 text-[#64748B] mb-1" />
                  <p className="text-[10px] font-semibold text-[#64748B]">+ Add another PDF</p>
                </div>
              </>
            )}
          </div>

          {/* Left Footer Info */}
          <div className="p-3 border-t border-[#E2E8F0] bg-white text-[10px] text-[#64748B] flex items-center justify-between shrink-0">
            <span>Course: {notebook.code || 'MCA Unit'}</span>
            <span className="font-semibold text-[#2563EB]">pgvector Indexed</span>
          </div>
        </aside>

        {/* ============================================================
            CENTER PANEL: AI Study Tutor Chat (Col 6 on lg)
        ============================================================ */}
        <section className="lg:col-span-6 bg-[#F8FAFC] flex flex-col min-h-[520px] lg:min-h-0 lg:h-full lg:overflow-hidden relative">
          {/* Chat Stream Header */}
          <div className="px-4 py-2.5 border-b border-[#E2E8F0] bg-white flex items-center justify-between shrink-0 shadow-2xs">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-[#2563EB]/10 text-[#2563EB] flex items-center justify-center shrink-0">
                <Bot className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-bold text-[#0F172A] truncate">AI Academic Tutor</h4>
                  <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                    Active
                  </span>
                </div>
                <p className="text-[10px] text-[#64748B] truncate">
                  {notebook.documents?.length || 0} document{notebook.documents?.length === 1 ? '' : 's'} indexed in this notebook
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onOpenSmartNotes}
                title="Open Smart Summary (Notebook Chat & Uploaded PDF Summaries)"
                className="px-2.5 py-1 text-[11px] font-semibold text-[#2563EB] hover:text-[#1E3A8A] bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer shadow-2xs"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Smart Summary</span>
              </button>

              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearChat}
                  title="Start a new chat (clear conversation history)"
                  className="px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>New Chat</span>
                </button>
              )}
            </div>
          </div>

          {/* Chat Stream Area */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
            {historyError && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span className="truncate">{historyError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => loadHistoryForNotebook(notebook.id)}
                  className="px-2.5 py-1 rounded-lg bg-white hover:bg-amber-100 border border-amber-300 text-amber-900 font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Retry</span>
                </button>
              </div>
            )}

            {isLoadingHistory && messages.length === 0 ? (
              <div className="mx-auto flex max-w-md flex-col items-center py-12 text-center px-4 text-xs text-[#64748B] gap-2">
                <Loader2 className="w-6 h-6 animate-spin text-[#2563EB]" />
                <span>Loading conversation...</span>
              </div>
            ) : messages.length === 0 ? (
              /* Clean Welcome State */
              <div className="mx-auto flex max-w-md flex-col items-center py-12 text-center px-4">
                <div className="mb-4 rounded-2xl bg-white p-4 shadow-xs border border-[#E2E8F0]">
                  <Bot className="w-8 h-8 text-[#2563EB]" />
                </div>
                <h1 className="text-lg sm:text-xl font-bold text-[#1E3A8A]">
                  AI Academic Tutor Workspace
                </h1>
                <p className="mt-2 text-xs sm:text-sm text-[#64748B] leading-relaxed">
                  Upload your course documents or notes in the sidebar, and ask any question below to begin your study session.
                </p>
              </div>
            ) : (
              /* Message List */
              messages.filter(Boolean).map((msg) => {
                const isAI = msg.sender === 'ai';
                const saveFailed = msg.persistenceStatus === 'failed';
                const isRetryingSave = retryingMessageId === msg.id;

                return (
                  <div
                    key={msg.id}
                    className={`flex items-start gap-3 ${
                      isAI ? 'justify-start' : 'justify-end'
                    }`}
                  >
                    {isAI && (
                      <div className="w-8 h-8 rounded-full bg-[#2563EB] text-white flex items-center justify-center shrink-0 mt-0.5 shadow-xs">
                        <Bot className="w-4 h-4" />
                      </div>
                    )}

                    <div
                      className={`max-w-[85%] rounded-2xl p-4 text-xs sm:text-sm leading-relaxed ${
                        isAI
                          ? 'bg-white border border-[#E2E8F0] text-[#0F172A] shadow-xs'
                          : 'bg-[#1E3A8A] text-white shadow-xs rounded-br-xs'
                      }`}
                    >
                      {/* Message Text with full Markdown formatting + Clickable Inline Citations */}
                      {isAI ? (
                        (() => {
                          const { markdown: renderedMarkdown, inlineCitations } =
                            prepareInlineCitationMarkdown(
                              msg.text || '',
                              notebook.documents || [],
                              msg.sourceReferences
                            );
                          return (
                            <div className="space-y-3 leading-relaxed text-[#0F172A] text-xs sm:text-sm [&_h3]:text-base [&_h3]:font-bold [&_h3]:text-[#1E3A8A] [&_h3]:mt-3 [&_h3]:mb-1.5 [&_h4]:text-sm [&_h4]:font-semibold [&_h4]:text-[#0F172A] [&_h4]:mt-2.5 [&_h4]:mb-1 [&_p]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:space-y-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:space-y-1 [&_strong]:font-semibold [&_strong]:text-[#0F172A] [&_table]:w-full [&_table]:my-3 [&_table]:border-collapse [&_th]:border [&_th]:border-slate-300 [&_th]:bg-slate-100 [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold [&_td]:border [&_td]:border-slate-200 [&_td]:px-2.5 [&_td]:py-1.5 [&_code]:bg-slate-100 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded [&_code]:font-mono [&_code]:text-[11px] [&_blockquote]:border-l-3 [&_blockquote]:border-[#2563EB] [&_blockquote]:pl-3 [&_blockquote]:italic [&_blockquote]:my-2 [&_hr]:my-3 [&_hr]:border-slate-200">
                              <Markdown
                                components={{
                                  a: ({ href, children }) => {
                                    if (href && href.startsWith('#studyai-cite-')) {
                                      const idx = parseInt(href.replace('#studyai-cite-', ''), 10);
                                      const citation = !Number.isNaN(idx)
                                        ? inlineCitations[idx]
                                        : undefined;
                                      if (citation) {
                                        return (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              onPreviewDocument(
                                                citation.doc,
                                                citation.page,
                                                citation.snippet
                                              )
                                            }
                                            title={`Open ${citation.doc.name} at Page ${citation.page}`}
                                            className="inline font-medium text-[#2563EB] hover:text-[#1E3A8A] underline decoration-blue-400/70 underline-offset-2 cursor-pointer transition-colors"
                                          >
                                            {children}
                                          </button>
                                        );
                                      }
                                    }
                                    return (
                                      <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-[#2563EB] hover:underline"
                                      >
                                        {children}
                                      </a>
                                    );
                                  },
                                }}
                              >
                                {renderedMarkdown}
                              </Markdown>
                            </div>
                          );
                        })()
                      ) : (
                        <div className="whitespace-pre-wrap leading-relaxed">{msg.text || ''}</div>
                      )}

                      {/* Relevant Source References - Clickable citations */}
                      {isAI && !msg.insufficientInfo && msg.sourceReferences && msg.sourceReferences.length > 0 && (
                        <div className="mt-3.5 pt-3 border-t border-[#E2E8F0] space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-[#64748B] flex items-center gap-1.5">
                              <FileText className="w-3.5 h-3.5 text-[#2563EB]" />
                              <span>Course Study References</span>
                            </span>
                            {msg.isGrounded && (
                              <span className="text-[10px] font-medium text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                                {msg.answerMode === 'combined'
                                  ? 'Sources + General Knowledge'
                                  : 'Verified from Material'}
                              </span>
                            )}
                          </div>
                          <div className="space-y-1.5">
                            {msg.sourceReferences.map((src, sIdx) => {
                              const matchingDoc = src.documentId
                                ? notebook.documents?.find((d) => d.id === src.documentId)
                                : matchDocumentFromLabel(src.docName || '', notebook.documents || []);
                              return (
                                <div
                                  key={sIdx}
                                  onClick={() => {
                                    if (matchingDoc) {
                                      onPreviewDocument(matchingDoc, src.page, src.snippet);
                                    } else {
                                      onShowToast(
                                        `Referenced document "${src.docName}" is not available in this notebook.`,
                                        'info'
                                      );
                                    }
                                  }}
                                  title={
                                    matchingDoc
                                      ? `Click to view Page ${src.page} in ${matchingDoc.name}`
                                      : 'Referenced document unavailable'
                                  }
                                  className="p-2.5 rounded-xl bg-slate-50 hover:bg-blue-50/70 border border-slate-200/80 hover:border-blue-300 text-[11px] text-slate-800 space-y-1 transition-all cursor-pointer group/src"
                                >
                                  <div className="font-semibold flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <FileText className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
                                      <span className="truncate text-[#1E3A8A] font-medium group-hover/src:underline">
                                        {src.docName} — {src.pageEnd && src.pageEnd > src.page ? `Pages ${src.page}–${src.pageEnd}` : `Page ${src.page}`}
                                      </span>
                                      <ExternalLink className="w-3 h-3 text-[#2563EB] opacity-0 group-hover/src:opacity-100 transition-opacity shrink-0" />
                                    </div>
                                    {src.section && (
                                      <span className="text-[10px] text-slate-500 font-normal truncate max-w-[150px] sm:max-w-[200px]">
                                        {src.section}
                                      </span>
                                    )}
                                  </div>
                                  {src.snippet && (
                                    <p className="text-[10.5px] text-slate-600 italic pl-2 border-l-2 border-[#2563EB]/40 line-clamp-2">
                                      "{src.snippet}"
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Footer Actions & Save Status */}
                      {isAI ? (
                        <div className="mt-2 pt-2 flex items-center justify-between gap-2 text-[10px] text-[#64748B]">
                          <div className="flex items-center gap-2">
                            <span>{msg.timestamp}</span>
                            {saveFailed && (
                              <button
                                type="button"
                                disabled={isRetryingSave}
                                onClick={() => handleRetryPersistMessage(msg)}
                                className="inline-flex items-center gap-1 text-rose-600 hover:text-rose-700 font-semibold cursor-pointer disabled:opacity-60"
                                title={msg.persistenceError || 'Click to retry saving this response'}
                              >
                                <AlertCircle className="w-3 h-3" />
                                <span>{isRetryingSave ? 'Saving...' : 'Not saved · Retry'}</span>
                              </button>
                            )}
                          </div>
                          <button
                            onClick={() => handleCopyText(msg.id, msg.text)}
                            className="p-1 hover:text-[#0F172A] rounded transition-colors flex items-center gap-1 font-medium"
                            title="Copy answer"
                          >
                            {copiedId === msg.id ? (
                              <Check className="w-3 h-3 text-[#16A34A]" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            <span>{copiedId === msg.id ? 'Copied' : 'Copy'}</span>
                          </button>
                        </div>
                      ) : (
                        saveFailed && (
                          <div className="mt-1.5 flex items-center justify-end gap-1.5 text-[10px] text-amber-200">
                            <AlertCircle className="w-3 h-3" />
                            <button
                              type="button"
                              disabled={isRetryingSave}
                              onClick={() => handleRetryPersistMessage(msg)}
                              className="underline hover:text-white font-semibold cursor-pointer disabled:opacity-60"
                            >
                              {isRetryingSave ? 'Saving...' : 'Not saved · Retry'}
                            </button>
                          </div>
                        )
                      )}
                    </div>

                    {!isAI && (
                      <div className="w-8 h-8 rounded-full bg-[#CBD5E1] text-[#0F172A] flex items-center justify-center shrink-0 mt-0.5 text-xs font-bold">
                        ME
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {isTyping && (
              <div className="flex items-center gap-2 text-xs text-[#64748B] pl-11">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2563EB]" />
                <span>
                  {answerScope === 'general'
                    ? 'Thinking...'
                    : answerScope === 'sources' || hasReadyDocs
                    ? 'Searching your sources...'
                    : 'Thinking...'}
                </span>
              </div>
            )}

            {chatError && !isTyping && (
              <div className="ml-11 max-w-[85%] rounded-2xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-800 shadow-xs">
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-rose-900">Unable to generate AI response</p>
                    <p className="mt-0.5 text-rose-700 leading-relaxed">{chatError.message}</p>
                    <div className="mt-2.5 flex items-center gap-2">
                      {chatError.retryable && (
                        <button
                          type="button"
                          onClick={handleRetryLastQuery}
                          className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Retry</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setChatError(null)}
                        className="px-2.5 py-1 rounded-lg bg-white hover:bg-rose-100 text-rose-700 border border-rose-200 font-medium transition-colors cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
            <div ref={chatBottomRef} />
          </div>

          {/* Chat Input Container (Matches Editorial Template) */}
          <div className="bg-white p-4 sm:p-5 border-t border-[#E2E8F0] shrink-0">
            <div className="mx-auto max-w-3xl mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1 rounded-lg bg-[#F1F5F9] p-0.5 border border-[#E2E8F0]">
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'sources', label: 'My Sources Only' },
                    { id: 'general', label: 'General Knowledge' },
                  ] as const
                ).map((opt) => {
                  const active = answerScope === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setAnswerScope(opt.id)}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                        active
                          ? 'bg-white text-[#2563EB] shadow-2xs border border-[#E2E8F0]'
                          : 'text-[#64748B] hover:text-[#0F172A]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <span className="text-[10px] text-[#64748B]">
                {answerScope === 'sources'
                  ? 'Strictly grounded in uploaded notebook documents'
                  : answerScope === 'general'
                  ? 'General AI explanations without notebook sources'
                  : hasReadyDocs
                  ? 'Uses uploaded sources when relevant'
                  : 'General help until documents are ready'}
              </span>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSendMessage();
              }}
              className="relative mx-auto max-w-3xl"
            >
              <input
                type="text"
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                placeholder={
                  answerScope === 'sources'
                    ? 'Ask strictly about your uploaded documents...'
                    : answerScope === 'general'
                    ? 'Ask any general study or coding question...'
                    : "Ask anything about your study material (e.g. 'What is 2NF?')..."
                }
                className="w-full rounded-2xl border border-[#E2E8F0] bg-[#F8FAFC] py-3.5 pl-5 pr-14 text-xs sm:text-sm text-[#0F172A] focus:border-[#2563EB] focus:outline-none focus:ring-1 focus:ring-[#2563EB] transition-all placeholder:text-[#94A3B8]"
              />
              <button
                type="submit"
                disabled={!inputValue.trim() || isTyping}
                className="absolute right-2 top-2 flex h-8 sm:h-9 w-8 sm:w-9 items-center justify-center rounded-xl bg-[#2563EB] text-white hover:bg-[#1E3A8A] disabled:opacity-50 transition-colors shadow-xs"
                aria-label="Send query"
              >
                <Send className="w-4 h-4" />
              </button>
            </form>
          </div>
        </section>

        {/* ============================================================
            RIGHT PANEL: Quick Actions & Study Progress (Col 3 on lg)
        ============================================================ */}
        <aside className="lg:col-span-3 bg-white flex flex-col lg:h-full lg:overflow-y-auto p-5 space-y-4">
          <h3 className="text-xs font-bold uppercase tracking-widest text-[#64748B]">
            Quick Actions
          </h3>

          <div className="space-y-3">
            {/* Action 1: Smart Summary (Upgraded) */}
            <button
              onClick={onOpenSmartNotes}
              className="w-full group flex flex-col items-start rounded-xl border border-[#2563EB]/40 bg-gradient-to-br from-blue-50/50 via-white to-indigo-50/30 p-4 text-left hover:bg-blue-50/70 hover:border-[#2563EB] transition-all shadow-xs relative overflow-hidden"
            >
              <div className="flex items-center justify-between w-full mb-3">
                <div className="rounded-lg bg-[#2563EB] p-2 text-white shadow-xs">
                  <Sparkles className="w-5 h-5" />
                </div>
                <span className="text-[10px] font-bold px-2 py-0.5 bg-blue-100 text-[#2563EB] rounded-full uppercase tracking-wider">
                  2 Sections
                </span>
              </div>
              <h4 className="text-sm font-bold text-[#0F172A] group-hover:text-[#2563EB] transition-colors">
                Smart Summary
              </h4>
              <p className="text-[11px] text-[#64748B] mt-1 leading-relaxed">
                Chat conversation synthesis & separate summaries for each uploaded PDF
              </p>
            </button>

            {/* Action 2: Practice Exam / 10 MCQs Quiz */}
            <button
              onClick={onStartExam}
              className="w-full group flex flex-col items-start rounded-xl border border-[#2563EB]/40 bg-[#ECF2FF]/30 p-4 text-left hover:bg-[#ECF2FF] hover:border-[#2563EB] transition-all shadow-xs relative overflow-hidden"
            >
              <div className="flex items-center justify-between w-full mb-3">
                <div className="rounded-lg bg-[#2563EB] p-2 text-white shadow-xs">
                  <Award className="w-5 h-5" />
                </div>
                <span className="text-[10px] font-extrabold px-2.5 py-0.5 bg-[#2563EB] text-white rounded-full uppercase tracking-wider">
                  10 MCQs
                </span>
              </div>
              <h4 className="text-sm font-bold text-[#0F172A] group-hover:text-[#2563EB] transition-colors">
                Generate Quiz (10 MCQs)
              </h4>
              <p className="text-[11px] text-[#64748B] mt-1 leading-relaxed">
                10-question timed quiz grounded in your notebook sources with weak topic diagnostics
              </p>
            </button>

            {/* Action 3: Question Bank */}
            <button
              onClick={onOpenQuestionGen}
              className="w-full group flex flex-col items-start rounded-xl border border-[#E2E8F0] p-4 text-left hover:bg-[#F1F5F9] hover:border-[#2563EB] transition-all shadow-xs cursor-pointer"
            >
              <div className="mb-3 rounded-lg bg-[#FEF3C7] p-2 text-[#D97706] group-hover:bg-[#D97706] group-hover:text-white transition-colors">
                <HelpCircle className="w-5 h-5" />
              </div>
              <h4 className="text-sm font-bold text-[#0F172A]">Question Bank</h4>
              <p className="text-[11px] text-[#64748B] mt-1">
                MCQs, True/False, Fill-in-Blank, Descriptive & Viva with citations
              </p>
            </button>

            {/* Saved Question Sets Section */}
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#64748B] flex items-center gap-1.5">
                  <Bookmark className="w-3.5 h-3.5 text-[#2563EB]" />
                  <span>Saved Question Sets</span>
                </h4>
                <button
                  type="button"
                  onClick={() => loadSavedSetsForNotebook(notebook.id)}
                  disabled={isLoadingSavedSets}
                  title="Refresh saved question sets"
                  className="p-1 rounded text-[#64748B] hover:text-[#0F172A] hover:bg-white transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${isLoadingSavedSets ? 'animate-spin' : ''}`} />
                </button>
              </div>

              {savedSetsError ? (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-[11px] text-rose-800 space-y-1.5">
                  <p>{savedSetsError}</p>
                  <button
                    type="button"
                    onClick={() => loadSavedSetsForNotebook(notebook.id)}
                    className="font-semibold underline cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              ) : isLoadingSavedSets && savedQuestionSets.length === 0 ? (
                <div className="py-3 flex items-center justify-center gap-1.5 text-[11px] text-[#64748B]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2563EB]" />
                  <span>Loading saved sets...</span>
                </div>
              ) : savedQuestionSets.length === 0 ? (
                <div className="py-2 text-[11px] text-[#64748B] leading-relaxed">
                  No saved sets yet. Generate questions in{' '}
                  <button
                    type="button"
                    onClick={onOpenQuestionGen}
                    className="font-semibold text-[#2563EB] hover:underline cursor-pointer"
                  >
                    Question Bank
                  </button>{' '}
                  and save sets for later revision.
                </div>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto pr-0.5">
                  {savedQuestionSets.map((setItem) => {
                    const isRenaming = renamingSetId === setItem.id;
                    const isConfirming = confirmDeleteSetId === setItem.id;
                    const isBusy = mutatingSetId === setItem.id;

                    return (
                      <div
                        key={setItem.id}
                        className="p-2.5 rounded-lg bg-white border border-[#E2E8F0] hover:border-[#2563EB] transition-colors space-y-1.5"
                      >
                        {isRenaming ? (
                          <div className="space-y-1.5">
                            <input
                              type="text"
                              value={renameTitleInput}
                              maxLength={200}
                              onChange={(e) => setRenameTitleInput(e.target.value)}
                              onKeyDown={async (e) => {
                                if (e.key === 'Escape') setRenamingSetId(null);
                              }}
                              className="w-full text-[11px] font-semibold px-2 py-1 rounded border border-blue-400"
                              autoFocus
                            />
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => setRenamingSetId(null)}
                                className="px-2 py-0.5 text-[10px] rounded border border-[#E2E8F0] text-[#64748B] cursor-pointer"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={!renameTitleInput.trim() || isBusy}
                                onClick={async () => {
                                  if (!renameTitleInput.trim() || isBusy) return;
                                  setMutatingSetId(setItem.id);
                                  try {
                                    const updated = await apiService.updateQuestionSet(setItem.id, {
                                      title: renameTitleInput.trim(),
                                    });
                                    setSavedQuestionSets((prev) =>
                                      prev.map((s) => (s.id === setItem.id ? updated : s))
                                    );
                                    setRenamingSetId(null);
                                    onQuestionSetsChanged?.();
                                    onShowToast('Saved set renamed', 'success');
                                  } catch (err: any) {
                                    onShowToast(err?.message || 'Rename failed', 'error');
                                  } finally {
                                    setMutatingSetId(null);
                                  }
                                }}
                                className="px-2 py-0.5 text-[10px] font-semibold rounded bg-[#2563EB] text-white disabled:opacity-50 cursor-pointer"
                              >
                                {isBusy ? 'Saving...' : 'Save'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenSavedQuestionSet
                                  ? onOpenSavedQuestionSet(setItem)
                                  : onOpenQuestionGen()
                              }
                              className="w-full text-left cursor-pointer group/set"
                            >
                              <p className="text-xs font-bold text-[#0F172A] group-hover/set:text-[#2563EB] truncate">
                                {setItem.title}
                              </p>
                              <p className="text-[10px] text-[#64748B] truncate tabular-nums">
                                {setItem.questionCount}Q · {setItem.questionType.replace('_', '/').toUpperCase()} ·{' '}
                                <span className="capitalize">{setItem.difficulty}</span>
                              </p>
                            </button>

                            <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#E2E8F0]/60 text-[10px]">
                              {isConfirming ? (
                                <div className="flex items-center gap-1.5 w-full justify-end">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={async () => {
                                      setMutatingSetId(setItem.id);
                                      try {
                                        await apiService.deleteQuestionSet(setItem.id);
                                        setSavedQuestionSets((prev) =>
                                          prev.filter((s) => s.id !== setItem.id)
                                        );
                                        setConfirmDeleteSetId(null);
                                        onQuestionSetsChanged?.();
                                        onShowToast('Saved question set deleted', 'info');
                                      } catch (err: any) {
                                        onShowToast(err?.message || 'Delete failed', 'error');
                                      } finally {
                                        setMutatingSetId(null);
                                      }
                                    }}
                                    className="px-2 py-0.5 rounded bg-rose-600 text-white font-semibold disabled:opacity-50 cursor-pointer"
                                  >
                                    {isBusy ? 'Deleting...' : 'Confirm'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteSetId(null)}
                                    className="px-2 py-0.5 rounded border border-[#E2E8F0] text-[#64748B] cursor-pointer"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <>
                                  <div className="flex items-center gap-2.5">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        onOpenSavedQuestionSet
                                          ? onOpenSavedQuestionSet(setItem)
                                          : onOpenQuestionGen()
                                      }
                                      className="font-semibold text-[#2563EB] hover:underline cursor-pointer"
                                    >
                                      Open Set
                                    </button>
                                    {onStartExamFromSavedSet &&
                                      isQuestionSetExamEligible(setItem.questions || []).eligible && (
                                        <button
                                          type="button"
                                          onClick={() => onStartExamFromSavedSet(setItem)}
                                          className="font-semibold text-emerald-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
                                        >
                                          <Award className="w-3 h-3" />
                                          <span>Start Exam</span>
                                        </button>
                                      )}
                                  </div>
                                  <div className="flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setRenamingSetId(setItem.id);
                                        setRenameTitleInput(setItem.title);
                                        setConfirmDeleteSetId(null);
                                      }}
                                      title="Rename question set"
                                      className="p-1 text-[#64748B] hover:text-[#2563EB] rounded cursor-pointer"
                                    >
                                      <Pencil className="w-3 h-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setConfirmDeleteSetId(setItem.id);
                                        setRenamingSetId(null);
                                      }}
                                      title="Delete question set"
                                      className="p-1 text-[#64748B] hover:text-rose-600 rounded cursor-pointer"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  </div>
                                </>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Action 4: Analytics */}
            <button
              onClick={onOpenAnalytics}
              className="w-full group flex flex-col items-start rounded-xl border border-[#E2E8F0] p-4 text-left hover:bg-[#F1F5F9] hover:border-[#2563EB] transition-all shadow-xs"
            >
              <div className="mb-3 rounded-lg bg-[#F1F5F9] p-2 text-[#2563EB] group-hover:bg-[#2563EB] group-hover:text-white transition-colors">
                <BarChart3 className="w-5 h-5" />
              </div>
              <h4 className="text-sm font-bold text-[#0F172A]">View Analytics</h4>
              <p className="text-[11px] text-[#64748B] mt-1">
                Accuracy & weak topic insights
              </p>
            </button>

            {/* Study Progress Card (Truthful Notebook Progress) */}
            {(() => {
              const completedDocsCount = notebook.documents.filter(
                (d) => d.status === 'COMPLETED' || d.status === 'ready'
              ).length;
              const failedDocsCount = notebook.documents.filter(
                (d) => d.status === 'FAILED' || d.status === 'error'
              ).length;
              const bestScore = Math.max(0, Math.min(100, Number(notebook.progress || 0)));
              const statusSubtitle =
                bestScore > 0
                  ? 'Best Exam Score'
                  : notebook.documentsCount > 0
                  ? `${completedDocsCount}/${notebook.documentsCount} Docs Ready`
                  : 'No Materials Yet';

              let progressSummary =
                'Upload study materials to enable grounded chat, summaries, and practice exams.';
              if (notebook.documentsCount > 0 && completedDocsCount === 0 && failedDocsCount > 0) {
                progressSummary =
                  'Some documents failed indexing. Retry or upload a clearer file to begin.';
              } else if (notebook.documentsCount > 0 && completedDocsCount === 0) {
                progressSummary =
                  'Documents are currently being indexed. Analytics will update once ready.';
              } else if (completedDocsCount > 0 && bestScore === 0) {
                progressSummary =
                  'Materials are ready. Complete a timed practice exam to track your notebook mastery.';
              } else if (bestScore >= 85) {
                progressSummary = `Strong exam performance recorded (${bestScore}% best). Focus on any remaining weak topics to stay sharp.`;
              } else if (bestScore > 0) {
                progressSummary = `Best recorded exam score: ${bestScore}%. Review weak topics and take another timed exam to improve.`;
              }

              return (
                <div className="rounded-2xl bg-[#1E3A8A] p-5 text-white shadow-lg shadow-blue-900/10 mt-4">
                  <h4 className="text-xs font-bold uppercase tracking-widest text-blue-200 mb-3">
                    Study Progress
                  </h4>
                  <div className="flex items-end justify-between gap-2 mb-2">
                    <span className="text-3xl font-bold tabular-nums">{bestScore}%</span>
                    <span className="text-[10px] text-blue-200 text-right">{statusSubtitle}</span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-white/20 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-white transition-all duration-500"
                      style={{ width: `${bestScore}%` }}
                    />
                  </div>
                  <p className="mt-4 text-[10px] text-blue-100 leading-relaxed">
                    {progressSummary}
                  </p>
                </div>
              );
            })()}
          </div>
        </aside>
      </div>
    </div>
  );
};
