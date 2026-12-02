import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  HelpCircle,
  Sparkles,
  CheckCircle2,
  Eye,
  EyeOff,
  AlertCircle,
  Bookmark,
  BookmarkCheck,
  FileText,
  ExternalLink,
  Pencil,
  Trash2,
  Check,
  RefreshCw,
  FolderOpen,
  AlertTriangle,
  Loader2,
  Award,
} from 'lucide-react';
import {
  DocumentItem,
  PracticeQuestion,
  QuestionDifficulty,
  QuestionDifficultyFilter,
  QuestionGeneratorPrefill,
  QuestionSetRecord,
  QuestionSourceReference,
  QuestionType,
} from '../types';
import { apiService, isQuestionSetExamEligible } from '../services/apiService';

interface QuestionGeneratorModalProps {
  isOpen: boolean;
  onClose: () => void;
  notebookId: string;
  notebookTitle: string;
  documents?: DocumentItem[];
  initialQuestionSet?: QuestionSetRecord | null;
  prefillContext?: QuestionGeneratorPrefill | null;
  onQuestionSetsChanged?: () => void;
  onPreviewDocument?: (doc: DocumentItem, targetPage?: number, targetSnippet?: string) => void;
  onShowToast?: (msg: string, type?: 'success' | 'info' | 'error') => void;
  onStartExamWithQuestions?: (
    questions: PracticeQuestion[],
    meta?: {
      sourceDocumentIds?: string[];
      sourceQuestionSetId?: string;
      topic?: string;
    }
  ) => void;
}

const QUESTION_TYPE_OPTIONS: Array<{ value: QuestionType; label: string; hint: string }> = [
  { value: 'mcq', label: 'MCQ (Multiple Choice)', hint: '4 options with single best answer' },
  { value: 'true_false', label: 'True / False', hint: 'Statement verification items' },
  { value: 'fill_blank', label: 'Fill in the Blank', hint: 'Key term & concept recall' },
  { value: 'short', label: 'Short Answer', hint: 'Concise 2–4 sentence responses' },
  { value: 'long', label: 'Long Answer', hint: 'Structured in-depth essay answers' },
  { value: 'conceptual', label: 'Conceptual', hint: 'Why/how & deep reasoning prompts' },
  { value: 'scenario', label: 'Scenario-Based', hint: 'Applied problem & case questions' },
  { value: 'viva', label: 'Viva Voce', hint: 'Oral exam & defense questions' },
];

const TYPE_LABEL_MAP: Record<QuestionType, string> = {
  mcq: 'MCQ',
  true_false: 'True / False',
  fill_blank: 'Fill in the Blank',
  short: 'Short Answer',
  long: 'Long Answer',
  conceptual: 'Conceptual',
  scenario: 'Scenario-Based',
  viva: 'Viva Voce',
};

const DIFFICULTY_OPTIONS: Array<{ value: QuestionDifficultyFilter; label: string }> = [
  { value: 'easy', label: 'Easy (Fundamentals)' },
  { value: 'medium', label: 'Medium (Standard Exam)' },
  { value: 'hard', label: 'Hard (Advanced / Analytical)' },
  { value: 'mixed', label: 'Mixed (Easy, Medium & Hard)' },
];

const formatDateLabel = (iso?: string): string => {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  return new Date(ts).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

const matchDocumentForRef = (
  ref: QuestionSourceReference,
  docs: DocumentItem[]
): DocumentItem | undefined => {
  if (ref.documentId) {
    const byId = docs.find((d) => d.id === ref.documentId);
    if (byId) return byId;
  }
  const targetName = (ref.docName || '').trim().toLowerCase();
  if (!targetName) return undefined;
  const byExact = docs.find((d) => d.name.trim().toLowerCase() === targetName);
  if (byExact) return byExact;
  const stem = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/\.(?:pdf|docx?|txt|md|png|jpe?g|webp)$/i, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ');
  const targetStem = stem(ref.docName || '');
  return docs.find((d) => stem(d.name) === targetStem);
};

export const QuestionGeneratorModal: React.FC<QuestionGeneratorModalProps> = ({
  isOpen,
  onClose,
  notebookId,
  notebookTitle,
  documents = [],
  initialQuestionSet = null,
  prefillContext = null,
  onQuestionSetsChanged,
  onPreviewDocument,
  onShowToast,
  onStartExamWithQuestions,
}) => {
  const completedDocs = useMemo(
    () => documents.filter((d) => d.status === 'COMPLETED' || d.status === 'ready'),
    [documents]
  );
  const completedDocIdsKey = useMemo(
    () => completedDocs.map((d) => d.id).join(','),
    [completedDocs]
  );

  // Navigation tab
  const [activeTab, setActiveTab] = useState<'generate' | 'saved'>('generate');

  // Generator Controls
  const [questionType, setQuestionType] = useState<QuestionType>('mcq');
  const [difficulty, setDifficulty] = useState<QuestionDifficultyFilter>('medium');
  const [countInput, setCountInput] = useState<string>('5');
  const [topic, setTopic] = useState<string>('All Topics');
  const [chapterOrSection, setChapterOrSection] = useState<string>('');
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [includeAnswers, setIncludeAnswers] = useState<boolean>(true);
  const [includeExplanations, setIncludeExplanations] = useState<boolean>(true);

  // Topics State
  const [topicsList, setTopicsList] = useState<string[]>(['All Topics']);
  const [isLoadingTopics, setIsLoadingTopics] = useState<boolean>(false);
  const [topicsError, setTopicsError] = useState<string | null>(null);

  // Generation & Results State
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [shortfallNotice, setShortfallNotice] = useState<string | null>(null);
  const [generatedQuestions, setGeneratedQuestions] = useState<PracticeQuestion[]>([]);
  const [groundedMeta, setGroundedMeta] = useState<{
    requestedCount: number;
    generatedCount: number;
    sourceDocuments: Array<{ id: string; originalFileName: string; totalPages: number }>;
  } | null>(null);

  // Interactive Practice State
  const [revealedMap, setRevealedMap] = useState<Record<string, boolean>>({});
  const [selectedOptions, setSelectedOptions] = useState<Record<string, number>>({});
  const [selectedTrueFalse, setSelectedTrueFalse] = useState<Record<string, 'True' | 'False'>>({});
  const [textAttemptMap, setTextAttemptMap] = useState<Record<string, string>>({});

  // Save Set State
  const [saveTitleInput, setSaveTitleInput] = useState<string>('');
  const [isSavingSet, setIsSavingSet] = useState<boolean>(false);
  const [activeSavedSet, setActiveSavedSet] = useState<QuestionSetRecord | null>(null);

  // Saved Question Sets Library State
  const [savedSets, setSavedSets] = useState<QuestionSetRecord[]>([]);
  const [isLoadingSets, setIsLoadingSets] = useState<boolean>(false);
  const [setsError, setSetsError] = useState<string | null>(null);
  const [renamingSetId, setRenamingSetId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const [isUpdatingSetId, setIsUpdatingSetId] = useState<string | null>(null);
  const [confirmDeleteSetId, setConfirmDeleteSetId] = useState<string | null>(null);
  const [isDeletingSetId, setIsDeletingSetId] = useState<string | null>(null);

  // Inline Question Edit State (for active saved set)
  const [editingQuestionId, setEditingQuestionId] = useState<string | null>(null);
  const [questionDraft, setQuestionDraft] = useState<{
    question: string;
    topic: string;
    difficulty: QuestionDifficulty;
    options: string[];
    correctAnswerText: string;
    correctAnswerIndex: number;
    correctAnswerBool: 'True' | 'False';
    explanation: string;
  } | null>(null);
  const [editQuestionError, setEditQuestionError] = useState<string | null>(null);
  const [isSavingQuestionEdit, setIsSavingQuestionEdit] = useState<boolean>(false);

  const activeNotebookRef = useRef<string>(notebookId);
  const generatingMutexRef = useRef<boolean>(false);
  activeNotebookRef.current = notebookId;

  const parsedCount = useMemo(() => {
    const trimmed = countInput.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1 || n > 20) return null;
    return n;
  }, [countInput]);

  const countValidationError =
    countInput.trim() === ''
      ? 'Enter a number from 1 to 20.'
      : parsedCount === null
      ? 'Question count must be a whole number between 1 and 20.'
      : null;

  const loadSavedSets = async (targetNotebookId: string) => {
    if (!targetNotebookId) {
      setSavedSets([]);
      return;
    }
    setIsLoadingSets(true);
    setSetsError(null);
    try {
      const list = await apiService.fetchQuestionSets(targetNotebookId);
      if (activeNotebookRef.current !== targetNotebookId) return;
      setSavedSets(list);
    } catch (err: any) {
      if (activeNotebookRef.current !== targetNotebookId) return;
      setSetsError(err?.message || 'Unable to load saved question sets.');
    } finally {
      if (activeNotebookRef.current === targetNotebookId) {
        setIsLoadingSets(false);
      }
    }
  };

  // Initialize / reset when modal opens or notebook changes
  useEffect(() => {
    if (!isOpen || !notebookId) return;

    activeNotebookRef.current = notebookId;
    setErrorMessage(null);
    setShortfallNotice(null);
    setTopicsError(null);
    setRevealedMap({});
    setSelectedOptions({});
    setSelectedTrueFalse({});
    setTextAttemptMap({});
    setEditingQuestionId(null);
    setQuestionDraft(null);
    setEditQuestionError(null);
    setConfirmDeleteSetId(null);
    setRenamingSetId(null);

    const readyIds = completedDocs.map((d) => d.id);
    const prefillDocIds =
      prefillContext && Array.isArray(prefillContext.documentIds) && prefillContext.documentIds.length > 0
        ? prefillContext.documentIds.filter((id) => readyIds.includes(id))
        : [];
    setSelectedDocIds(prefillDocIds.length > 0 ? prefillDocIds : readyIds);

    if (initialQuestionSet && initialQuestionSet.notebookId === notebookId) {
      setActiveTab('generate');
      setActiveSavedSet(initialQuestionSet);
      setGeneratedQuestions(initialQuestionSet.questions || []);
      setQuestionType(initialQuestionSet.questionType);
      setDifficulty(initialQuestionSet.difficulty);
      setTopic(initialQuestionSet.topic || 'All Topics');
      setSaveTitleInput(initialQuestionSet.title);
      setGroundedMeta({
        requestedCount: initialQuestionSet.questionCount,
        generatedCount: initialQuestionSet.questions.length,
        sourceDocuments: (initialQuestionSet.sourceDocumentNames || []).map((name, i) => ({
          id: initialQuestionSet.sourceDocumentIds?.[i] || `${i}`,
          originalFileName: name,
          totalPages: 0,
        })),
      });
    } else {
      setActiveTab('generate');
      setActiveSavedSet(null);
      setGeneratedQuestions([]);
      setGroundedMeta(null);
      setTopic('All Topics');
      setChapterOrSection(prefillContext?.topic?.trim() || '');
      setSaveTitleInput('');
    }

    loadSavedSets(notebookId);
  }, [isOpen, notebookId, initialQuestionSet?.id, prefillContext?.nonce, completedDocIdsKey]);

  // Load topics dynamically whenever modal opens or selected documents change
  useEffect(() => {
    if (!isOpen || !notebookId) return;
    if (completedDocs.length === 0 || selectedDocIds.length === 0) {
      setTopicsList(['All Topics']);
      setTopic('All Topics');
      setTopicsError(null);
      return;
    }

    let active = true;
    setIsLoadingTopics(true);
    setTopicsError(null);

    apiService
      .fetchNotebookQuestionTopics(notebookId, selectedDocIds)
      .then((topics) => {
        if (!active || activeNotebookRef.current !== notebookId) return;
        const clean = topics.length > 0 ? topics : ['All Topics'];
        setTopicsList(clean);
        const prefillTopicNorm = (prefillContext?.topic || '').trim().toLowerCase();
        const prefillMatch = prefillTopicNorm
          ? clean.find((t) => t.trim().toLowerCase() === prefillTopicNorm)
          : undefined;
        setTopic((prev) => (prefillMatch ? prefillMatch : clean.includes(prev) ? prev : 'All Topics'));
      })
      .catch((err: any) => {
        if (!active || activeNotebookRef.current !== notebookId) return;
        setTopicsList(['All Topics']);
        setTopicsError(err?.message || 'Unable to load extracted document topics.');
      })
      .finally(() => {
        if (active && activeNotebookRef.current === notebookId) {
          setIsLoadingTopics(false);
        }
      });

    return () => {
      active = false;
    };
  }, [isOpen, notebookId, selectedDocIds.join(','), completedDocs.length, prefillContext?.nonce]);

  if (!isOpen) return null;

  const toggleDocSelection = (docId: string) => {
    setSelectedDocIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    );
  };

  const handleGenerate = async (overrideType?: QuestionType, overrideCount?: number) => {
    if (generatingMutexRef.current || isGenerating) return;
    if (!notebookId) {
      setErrorMessage('Please select or create a notebook before generating questions.');
      return;
    }
    if (completedDocs.length === 0) {
      setErrorMessage('Upload and finish indexing at least one document before generating questions.');
      return;
    }
    if (selectedDocIds.length === 0) {
      setErrorMessage('Select at least one indexed source document above.');
      return;
    }

    const activeType = overrideType ?? questionType;
    const activeCount = overrideCount ?? parsedCount;
    if (!activeCount || activeCount < 1 || activeCount > 20) {
      setErrorMessage('Question count must be between 1 and 20.');
      return;
    }

    generatingMutexRef.current = true;
    setIsGenerating(true);
    setErrorMessage(null);
    setShortfallNotice(null);
    setRevealedMap({});
    setSelectedOptions({});
    setSelectedTrueFalse({});
    setTextAttemptMap({});
    setActiveSavedSet(null);
    setEditingQuestionId(null);
    setQuestionDraft(null);

    try {
      const result = await apiService.generatePracticeQuestions({
        notebookId,
        questionType: activeType,
        difficulty,
        count: activeCount,
        topic,
        chapterOrSection: chapterOrSection.trim() || undefined,
        documentIds: selectedDocIds,
        includeAnswers,
        includeExplanations,
      });

      if (activeNotebookRef.current !== notebookId) return;

      setGeneratedQuestions(result.questions);
      setGroundedMeta({
        requestedCount: result.requestedCount,
        generatedCount: result.generatedCount,
        sourceDocuments: result.sourceDocuments,
      });
      if (result.shortfallNotice) {
        setShortfallNotice(result.shortfallNotice);
      }
      if (result.topics.length > 0) {
        setTopicsList(result.topics);
      }

      const focusLabel =
        chapterOrSection.trim() || (topic && topic !== 'All Topics' ? topic : notebookTitle);
      setSaveTitleInput(`${focusLabel} · ${TYPE_LABEL_MAP[activeType]}`.slice(0, 120));
    } catch (err: any) {
      if (activeNotebookRef.current !== notebookId) return;
      setGeneratedQuestions([]);
      setGroundedMeta(null);
      setErrorMessage(
        err?.message ||
          'Failed to generate questions. Ensure your selected documents contain matching study material.'
      );
    } finally {
      generatingMutexRef.current = false;
      if (activeNotebookRef.current === notebookId) {
        setIsGenerating(false);
      }
    }
  };

  const handleSaveCurrentSet = async () => {
    if (isSavingSet || generatedQuestions.length === 0) return;
    const cleanTitle = saveTitleInput.trim();
    if (!cleanTitle) {
      setErrorMessage('Please enter a title before saving this question set.');
      return;
    }
    if (cleanTitle.length > 200) {
      setErrorMessage('Question set title must be 200 characters or fewer.');
      return;
    }

    setIsSavingSet(true);
    setErrorMessage(null);
    try {
      const sourceDocs =
        groundedMeta?.sourceDocuments && groundedMeta.sourceDocuments.length > 0
          ? groundedMeta.sourceDocuments
          : completedDocs
              .filter((d) => selectedDocIds.includes(d.id))
              .map((d) => ({ id: d.id, originalFileName: d.name }));

      const effectiveTopic =
        chapterOrSection.trim() || (topic && topic !== 'All Topics' ? topic : 'All Topics');

      const saved = await apiService.createQuestionSet({
        notebookId,
        title: cleanTitle,
        sourceDocumentIds: sourceDocs.map((d) => d.id),
        sourceDocumentNames: sourceDocs.map((d) => d.originalFileName),
        topic: effectiveTopic,
        questionType: generatedQuestions[0]?.type || questionType,
        difficulty,
        includeAnswers,
        questions: generatedQuestions,
      });

      if (activeNotebookRef.current !== notebookId) return;
      setActiveSavedSet(saved);
      setSavedSets((prev) => [saved, ...prev.filter((s) => s.id !== saved.id)]);
      onQuestionSetsChanged?.();
      onShowToast?.(`Saved question set "${saved.title}"`, 'success');
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to save question set.');
    } finally {
      setIsSavingSet(false);
    }
  };

  const handleOpenSavedSet = (setItem: QuestionSetRecord) => {
    setActiveSavedSet(setItem);
    setGeneratedQuestions(setItem.questions || []);
    setQuestionType(setItem.questionType);
    setDifficulty(setItem.difficulty);
    setTopic(setItem.topic || 'All Topics');
    setIncludeAnswers(setItem.includeAnswers);
    setSaveTitleInput(setItem.title);
    setShortfallNotice(null);
    setErrorMessage(null);
    setRevealedMap({});
    setSelectedOptions({});
    setSelectedTrueFalse({});
    setTextAttemptMap({});
    setEditingQuestionId(null);
    setQuestionDraft(null);
    setGroundedMeta({
      requestedCount: setItem.questionCount,
      generatedCount: setItem.questions.length,
      sourceDocuments: (setItem.sourceDocumentNames || []).map((name, idx) => ({
        id: setItem.sourceDocumentIds?.[idx] || `${idx}`,
        originalFileName: name,
        totalPages: 0,
      })),
    });
    setActiveTab('generate');
  };

  const handleSaveRename = async (setId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed.length > 200 || isUpdatingSetId) return;
    setIsUpdatingSetId(setId);
    setSetsError(null);
    try {
      const updated = await apiService.updateQuestionSet(setId, { title: trimmed });
      setSavedSets((prev) => prev.map((s) => (s.id === setId ? updated : s)));
      if (activeSavedSet?.id === setId) {
        setActiveSavedSet(updated);
        setSaveTitleInput(updated.title);
      }
      setRenamingSetId(null);
      onQuestionSetsChanged?.();
      onShowToast?.('Question set renamed', 'success');
    } catch (err: any) {
      setSetsError(err?.message || 'Failed to rename question set.');
    } finally {
      setIsUpdatingSetId(null);
    }
  };

  const handleConfirmDeleteSet = async (setId: string) => {
    if (isDeletingSetId) return;
    setIsDeletingSetId(setId);
    setSetsError(null);
    try {
      await apiService.deleteQuestionSet(setId);
      setSavedSets((prev) => prev.filter((s) => s.id !== setId));
      if (activeSavedSet?.id === setId) {
        setActiveSavedSet(null);
      }
      setConfirmDeleteSetId(null);
      onQuestionSetsChanged?.();
      onShowToast?.('Saved question set deleted', 'info');
    } catch (err: any) {
      setSetsError(err?.message || 'Failed to delete saved question set.');
    } finally {
      setIsDeletingSetId(null);
    }
  };

  const beginEditQuestion = (q: PracticeQuestion) => {
    setEditingQuestionId(q.id);
    setEditQuestionError(null);
    const currentIdx =
      q.type === 'mcq' && q.correctAnswer !== undefined && q.correctAnswer !== null
        ? Math.max(0, Math.min(3, Number(q.correctAnswer) || 0))
        : 0;
    const currentBool: 'True' | 'False' =
      String(q.correctAnswer).toLowerCase() === 'false' ? 'False' : 'True';
    setQuestionDraft({
      question: q.question,
      topic: q.topic || 'General',
      difficulty: q.difficulty || 'medium',
      options: q.type === 'mcq' ? [...(q.options || ['', '', '', ''])].slice(0, 4) : [],
      correctAnswerText:
        q.type !== 'mcq' && q.type !== 'true_false' && q.correctAnswer !== undefined
          ? String(q.correctAnswer)
          : '',
      correctAnswerIndex: currentIdx,
      correctAnswerBool: currentBool,
      explanation: q.explanation || '',
    });
  };

  const handleSaveEditedQuestion = async (q: PracticeQuestion) => {
    if (!activeSavedSet || !questionDraft || isSavingQuestionEdit) return;
    const trimmedPrompt = questionDraft.question.trim();
    if (trimmedPrompt.length < 5) {
      setEditQuestionError('Question text must be at least 5 characters.');
      return;
    }

    let cleanedOptions: string[] | undefined = q.options;
    let updatedAnswer: number | string | boolean | undefined = q.correctAnswer;

    if (q.type === 'mcq') {
      cleanedOptions = questionDraft.options.map((o) => o.trim());
      if (
        cleanedOptions.length !== 4 ||
        cleanedOptions.some((o) => !o) ||
        new Set(cleanedOptions.map((o) => o.toLowerCase())).size !== 4
      ) {
        setEditQuestionError('MCQ questions require 4 distinct non-empty options.');
        return;
      }
      updatedAnswer = questionDraft.correctAnswerIndex;
    } else if (q.type === 'true_false') {
      cleanedOptions = ['True', 'False'];
      updatedAnswer = questionDraft.correctAnswerBool;
    } else {
      updatedAnswer = questionDraft.correctAnswerText.trim() || undefined;
    }

    const updatedList: PracticeQuestion[] = generatedQuestions.map((item) => {
      if (item.id !== q.id) return item;
      return {
        ...item,
        question: trimmedPrompt,
        topic: questionDraft.topic.trim() || 'General',
        difficulty: questionDraft.difficulty,
        ...(cleanedOptions ? { options: cleanedOptions } : {}),
        ...(updatedAnswer !== undefined ? { correctAnswer: updatedAnswer } : {}),
        ...(questionDraft.explanation.trim()
          ? { explanation: questionDraft.explanation.trim() }
          : { explanation: undefined }),
      };
    });

    setIsSavingQuestionEdit(true);
    setEditQuestionError(null);
    try {
      const updatedSet = await apiService.updateQuestionSet(activeSavedSet.id, {
        questions: updatedList,
      });
      setActiveSavedSet(updatedSet);
      setGeneratedQuestions(updatedSet.questions);
      setSavedSets((prev) => prev.map((s) => (s.id === updatedSet.id ? updatedSet : s)));
      setEditingQuestionId(null);
      setQuestionDraft(null);
      onQuestionSetsChanged?.();
      onShowToast?.('Question updated in saved set', 'success');
    } catch (err: any) {
      setEditQuestionError(err?.message || 'Failed to save edited question.');
    } finally {
      setIsSavingQuestionEdit(false);
    }
  };

  const handleCitationClick = (ref: QuestionSourceReference) => {
    const matchedDoc = matchDocumentForRef(ref, documents);
    if (!matchedDoc) {
      onShowToast?.(
        `Source document "${ref.docName}" is no longer available in this notebook.`,
        'info'
      );
      return;
    }
    if (onPreviewDocument) {
      onPreviewDocument(matchedDoc, ref.pageStart, ref.snippet);
    }
  };

  const toggleReveal = (qId: string) => {
    setRevealedMap((prev) => ({
      ...prev,
      [qId]: !prev[qId],
    }));
  };

  const examEligibility = isQuestionSetExamEligible(generatedQuestions);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 overflow-y-auto">
      <div
        className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs transition-opacity"
        onClick={onClose}
      />

      <div className="relative bg-white dark:bg-slate-900 rounded-2xl max-w-4xl w-full max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 dark:border-slate-800 z-10 my-auto">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-slate-50/80 dark:bg-slate-900 rounded-t-2xl">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-xs shrink-0">
              <HelpCircle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-slate-100 truncate">
                Practice Question Generator
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                Notebook: <span className="font-semibold text-blue-600 dark:text-blue-400">{notebookTitle}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Tabs */}
            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab('generate')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === 'generate'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Generate & Practice
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('saved')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer inline-flex items-center gap-1.5 ${
                  activeTab === 'saved'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Bookmark className="w-3.5 h-3.5" />
                <span>Saved Sets</span>
                <span className="tabular-nums opacity-80">({savedSets.length})</span>
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close Question Generator"
              className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
          {activeTab === 'saved' ? (
            /* ============================================================
               SAVED QUESTION SETS LIBRARY TAB
            ============================================================ */
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    Saved Question Sets
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Reopen saved sets for practice, rename titles, edit individual questions, or delete sets.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => loadSavedSets(notebookId)}
                  disabled={isLoadingSets}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingSets ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              </div>

              {setsError && (
                <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 flex items-center justify-between gap-3 text-xs text-rose-800 dark:text-rose-200">
                  <div className="flex items-center gap-2 min-w-0">
                    <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                    <span className="truncate">{setsError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => loadSavedSets(notebookId)}
                    className="px-2.5 py-1 rounded-md bg-white dark:bg-slate-800 border border-rose-300 dark:border-rose-700 font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}

              {isLoadingSets && savedSets.length === 0 ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                  <span>Loading saved question sets...</span>
                </div>
              ) : savedSets.length === 0 && !setsError ? (
                <div className="text-center py-12 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-2xl p-6">
                  <Bookmark className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto mb-3" />
                  <h4 className="text-sm font-bold text-slate-800 dark:text-slate-200 mb-1">
                    No saved question sets yet
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto mb-4">
                    Generate a practice set from your notebook documents and click <strong>Save Set</strong> to keep it here for revision.
                  </p>
                  <button
                    type="button"
                    onClick={() => setActiveTab('generate')}
                    className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
                  >
                    Create Question Set
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-slate-200 dark:divide-slate-800 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                  {savedSets.map((setItem) => {
                    const isRenaming = renamingSetId === setItem.id;
                    const isConfirmingDelete = confirmDeleteSetId === setItem.id;
                    const isActive = activeSavedSet?.id === setItem.id;

                    return (
                      <div
                        key={setItem.id}
                        className={`p-4 transition-colors ${
                          isActive
                            ? 'bg-blue-50/50 dark:bg-blue-950/20'
                            : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="min-w-0 flex-1 space-y-1">
                            {isRenaming ? (
                              <div className="flex items-center gap-2">
                                <input
                                  type="text"
                                  value={renameDraft}
                                  maxLength={200}
                                  onChange={(e) => setRenameDraft(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') handleSaveRename(setItem.id);
                                    if (e.key === 'Escape') setRenamingSetId(null);
                                  }}
                                  className="flex-1 min-w-0 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                                  autoFocus
                                />
                                <button
                                  type="button"
                                  disabled={!renameDraft.trim() || isUpdatingSetId === setItem.id}
                                  onClick={() => handleSaveRename(setItem.id)}
                                  className="px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  {isUpdatingSetId === setItem.id ? 'Saving...' : 'Save'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRenamingSetId(null)}
                                  className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <h5 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                                {setItem.title}
                              </h5>
                            )}

                            <p className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                              <span className="font-semibold text-slate-700 dark:text-slate-300">
                                {setItem.questionCount} question{setItem.questionCount === 1 ? '' : 's'}
                              </span>
                              <span>·</span>
                              <span>{TYPE_LABEL_MAP[setItem.questionType] || setItem.questionType}</span>
                              <span>·</span>
                              <span className="capitalize">{setItem.difficulty}</span>
                              <span>·</span>
                              <span>Topic: {setItem.topic}</span>
                              {setItem.createdAt && (
                                <>
                                  <span>·</span>
                                  <span>{formatDateLabel(setItem.createdAt)}</span>
                                </>
                              )}
                            </p>

                            {setItem.sourceDocumentNames && setItem.sourceDocumentNames.length > 0 && (
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                Sources: {setItem.sourceDocumentNames.join(', ')}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {isConfirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  disabled={isDeletingSetId === setItem.id}
                                  onClick={() => handleConfirmDeleteSet(setItem.id)}
                                  className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                                >
                                  {isDeletingSetId === setItem.id ? 'Deleting...' : 'Confirm Delete'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteSetId(null)}
                                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <>
                                {isQuestionSetExamEligible(setItem.questions || []).eligible &&
                                  onStartExamWithQuestions && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        onStartExamWithQuestions(setItem.questions, {
                                          sourceDocumentIds: setItem.sourceDocumentIds || [],
                                          sourceQuestionSetId: setItem.id,
                                          topic: setItem.topic,
                                        });
                                        onClose();
                                      }}
                                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                                    >
                                      <Award className="w-3.5 h-3.5" />
                                      <span>Start Exam</span>
                                    </button>
                                  )}
                                <button
                                  type="button"
                                  onClick={() => handleOpenSavedSet(setItem)}
                                  className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  <FolderOpen className="w-3.5 h-3.5" />
                                  <span>Open</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRenamingSetId(setItem.id);
                                    setRenameDraft(setItem.title);
                                    setConfirmDeleteSetId(null);
                                  }}
                                  title="Rename set"
                                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmDeleteSetId(setItem.id);
                                    setRenamingSetId(null);
                                  }}
                                  title="Delete set"
                                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-rose-600 hover:border-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            /* ============================================================
               GENERATE & PRACTICE TAB
            ============================================================ */
            <>
              {/* Source Document Selection (Multi-PDF) */}
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <span className="block text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                      Source Documents ({selectedDocIds.length} of {completedDocs.length} selected)
                    </span>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Select one or multiple indexed PDFs in this notebook to ground generated questions.
                    </p>
                  </div>
                  {completedDocs.length > 0 && (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setSelectedDocIds(completedDocs.map((d) => d.id))}
                        className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Select All
                      </button>
                      <span className="text-slate-300 dark:text-slate-700">|</span>
                      <button
                        type="button"
                        onClick={() => setSelectedDocIds([])}
                        className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>

                {completedDocs.length === 0 ? (
                  <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>
                      No indexed study documents are ready in this notebook yet. Upload a PDF or document and wait for indexing to complete.
                    </span>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-36 overflow-y-auto pr-1">
                    {completedDocs.map((doc) => {
                      const checked = selectedDocIds.includes(doc.id);
                      return (
                        <label
                          key={doc.id}
                          className={`flex items-center gap-2.5 p-2.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                            checked
                              ? 'border-blue-400 bg-blue-50/70 dark:bg-blue-950/30 text-slate-900 dark:text-slate-100'
                              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:border-slate-300'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleDocSelection(doc.id)}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 shrink-0"
                          />
                          <FileText className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                          <span className="truncate flex-1 font-medium" title={doc.name}>
                            {doc.name}
                          </span>
                          <span className="text-[10px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                            {doc.pages}p
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}

                {completedDocs.length > 0 && selectedDocIds.length === 0 && (
                  <p className="text-[11px] font-medium text-rose-600 dark:text-rose-400">
                    Select at least one document to generate grounded questions.
                  </p>
                )}
              </div>

              {/* Generator Controls Grid */}
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                  {/* Question Type (All 8) */}
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1">
                      Question Type
                    </label>
                    <select
                      value={questionType}
                      onChange={(e) => setQuestionType(e.target.value as QuestionType)}
                      className="w-full text-xs font-medium bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800 dark:text-slate-100"
                    >
                      {QUESTION_TYPE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Difficulty (Easy, Medium, Hard, Mixed) */}
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1">
                      Difficulty
                    </label>
                    <select
                      value={difficulty}
                      onChange={(e) => setDifficulty(e.target.value as QuestionDifficultyFilter)}
                      className="w-full text-xs font-medium bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800 dark:text-slate-100"
                    >
                      {DIFFICULTY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Question Count (1-20 custom + quick presets) */}
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1">
                      Count (1–20)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={1}
                        max={20}
                        value={countInput}
                        onChange={(e) => setCountInput(e.target.value)}
                        aria-label="Number of questions"
                        className="w-16 text-xs font-semibold text-center tabular-nums bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2 py-2 text-slate-800 dark:text-slate-100"
                      />
                      <div className="flex-1 grid grid-cols-4 gap-1">
                        {[3, 5, 10, 15].map((num) => (
                          <button
                            key={num}
                            type="button"
                            onClick={() => setCountInput(String(num))}
                            className={`py-2 text-[11px] font-semibold rounded-lg border tabular-nums transition-colors cursor-pointer ${
                              parsedCount === num
                                ? 'bg-blue-600 text-white border-blue-600'
                                : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
                            }`}
                          >
                            {num}
                          </button>
                        ))}
                      </div>
                    </div>
                    {countValidationError && (
                      <p className="mt-1 text-[10px] font-medium text-rose-600 dark:text-rose-400">
                        {countValidationError}
                      </p>
                    )}
                  </div>

                  {/* Topic Selection */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                        Topic
                      </label>
                      {topic !== 'All Topics' && (
                        <button
                          type="button"
                          onClick={() => setTopic('All Topics')}
                          className="text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          All Topics
                        </button>
                      )}
                    </div>
                    <select
                      value={topic}
                      disabled={isLoadingTopics}
                      onChange={(e) => setTopic(e.target.value)}
                      className="w-full text-xs font-medium bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800 dark:text-slate-100 disabled:opacity-60"
                    >
                      {topicsList.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                    {topicsError && (
                      <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">{topicsError}</p>
                    )}
                  </div>
                </div>

                {/* Chapter / Section Focus & Answer/Explanation Toggles */}
                <div className="pt-2 border-t border-slate-200 dark:border-slate-700 grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
                  <div className="sm:col-span-6 relative">
                    <input
                      type="text"
                      value={chapterOrSection}
                      onChange={(e) => setChapterOrSection(e.target.value)}
                      placeholder="Optional chapter, section, or specific keyword focus..."
                      className="w-full text-xs bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg pl-3 pr-8 py-2 text-slate-800 dark:text-slate-100 placeholder:text-slate-400"
                    />
                    {chapterOrSection && (
                      <button
                        type="button"
                        onClick={() => setChapterOrSection('')}
                        aria-label="Clear chapter or section filter"
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <div className="sm:col-span-6 flex flex-wrap items-center sm:justify-end gap-4 text-xs">
                    <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={includeAnswers}
                        onChange={(e) => setIncludeAnswers(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span>Include Answers</span>
                    </label>
                    <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={includeExplanations}
                        onChange={(e) => setIncludeExplanations(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span>Include Explanations</span>
                    </label>
                  </div>
                </div>
              </div>

              {/* Generate Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>
                    {QUESTION_TYPE_OPTIONS.find((o) => o.value === questionType)?.hint ||
                      'Grounded in selected notebook documents'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => handleGenerate()}
                  disabled={
                    isGenerating ||
                    completedDocs.length === 0 ||
                    selectedDocIds.length === 0 ||
                    countValidationError !== null
                  }
                  className="px-5 py-2.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg shadow-sm shadow-blue-600/20 transition-all inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Sparkles className={`w-4 h-4 ${isGenerating ? 'animate-spin' : ''}`} />
                  <span>{isGenerating ? 'Generating Questions...' : 'Generate Questions'}</span>
                </button>
              </div>

              {/* Error Banner */}
              {errorMessage && (
                <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 flex items-start gap-2.5 text-xs text-rose-900 dark:text-rose-200">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <p className="font-semibold leading-relaxed">{errorMessage}</p>
                </div>
              )}

              {/* Shortfall Notice */}
              {shortfallNotice && (
                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">{shortfallNotice}</p>
                </div>
              )}

              {/* Empty / Loading State Before Results */}
              {generatedQuestions.length === 0 && !isGenerating && (
                <div className="text-center py-10 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-2xl p-6">
                  <HelpCircle className="w-11 h-11 text-slate-300 dark:text-slate-600 mx-auto mb-3" />
                  <h4 className="font-bold text-slate-800 dark:text-slate-200 text-sm mb-1">
                    Ready to generate practice questions
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto mb-4">
                    Select source documents, choose any of the 8 question formats, difficulty, count, and topic above, or inspect your previously saved sets.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      disabled={completedDocs.length === 0 || selectedDocIds.length === 0}
                      onClick={() => {
                        setQuestionType('mcq');
                        setCountInput('5');
                        handleGenerate('mcq', 5);
                      }}
                      className="px-4 py-2 text-xs font-semibold text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 rounded-lg border border-blue-200 dark:border-blue-800 transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      Quick Generate 5 MCQs
                    </button>
                    {savedSets.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setActiveTab('saved')}
                        className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50 rounded-lg border border-slate-200 dark:border-slate-700 transition-colors cursor-pointer"
                      >
                        Browse {savedSets.length} Saved Set{savedSets.length === 1 ? '' : 's'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {isGenerating && (
                <div className="py-10 flex flex-col items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                  <span>Retrieving matching passages & verifying source citations...</span>
                </div>
              )}

              {/* Results Header & Save Bar */}
              {generatedQuestions.length > 0 && !isGenerating && (
                <div className="space-y-4">
                  {/* Save / Active Set Bar */}
                  <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    {activeSavedSet ? (
                      <div className="flex items-center justify-between gap-2 w-full flex-wrap">
                        <div className="flex items-center gap-2 min-w-0">
                          <BookmarkCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                            Saved Set: {activeSavedSet.title}
                          </span>
                        </div>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          Click Edit on any question below to customize and persist changes
                        </span>
                      </div>
                    ) : (
                      <>
                        <div className="flex-1 min-w-0 flex items-center gap-2">
                          <Bookmark className="w-4 h-4 text-blue-600 shrink-0" />
                          <input
                            type="text"
                            value={saveTitleInput}
                            maxLength={200}
                            onChange={(e) => setSaveTitleInput(e.target.value)}
                            placeholder="Title for this question set..."
                            className="flex-1 min-w-0 text-xs font-medium bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-3 py-1.5 text-slate-800 dark:text-slate-100"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={isSavingSet || !saveTitleInput.trim()}
                          onClick={handleSaveCurrentSet}
                          className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                        >
                          <Bookmark className="w-3.5 h-3.5" />
                          <span>{isSavingSet ? 'Saving...' : 'Save Set'}</span>
                        </button>
                      </>
                    )}
                  </div>

                  {/* Summary Strip */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="text-slate-600 dark:text-slate-300 font-medium tabular-nums">
                      Showing <strong className="text-slate-900 dark:text-white">{generatedQuestions.length}</strong> question
                      {generatedQuestions.length === 1 ? '' : 's'}
                      {groundedMeta?.sourceDocuments && groundedMeta.sourceDocuments.length > 0 && (
                        <span className="text-slate-500 dark:text-slate-400">
                          {' '}
                          · Sources: {groundedMeta.sourceDocuments.map((d) => d.originalFileName).join(', ')}
                        </span>
                      )}
                    </div>
                    {examEligibility.eligible && onStartExamWithQuestions ? (
                      <button
                        type="button"
                        onClick={() => {
                          const sourceIds =
                            activeSavedSet?.sourceDocumentIds && activeSavedSet.sourceDocumentIds.length > 0
                              ? activeSavedSet.sourceDocumentIds
                              : groundedMeta?.sourceDocuments.map((d) => d.id) || selectedDocIds;
                          onStartExamWithQuestions(generatedQuestions, {
                            sourceDocumentIds: sourceIds,
                            sourceQuestionSetId: activeSavedSet?.id,
                            topic:
                              activeSavedSet?.topic ||
                              (topic !== 'All Topics' ? topic : chapterOrSection.trim() || undefined),
                          });
                          onClose();
                        }}
                        className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Award className="w-3.5 h-3.5" />
                        <span>Take Timed Practice Exam</span>
                      </button>
                    ) : (
                      examEligibility.reason && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {examEligibility.reason}
                        </span>
                      )
                    )}
                  </div>

                  {/* Question Cards */}
                  {generatedQuestions.map((q, idx) => {
                    const isRevealed = !!revealedMap[q.id];
                    const selectedOpt = selectedOptions[q.id];
                    const selectedTf = selectedTrueFalse[q.id];
                    const isMcqCard =
                      q.type === 'mcq' && Array.isArray(q.options) && q.options.length === 4;
                    const isTfCard = q.type === 'true_false';
                    const isFillBlankCard = q.type === 'fill_blank';
                    const isEditingThis = editingQuestionId === q.id && questionDraft !== null;
                    const hasAnswerOrExplanation =
                      (q.correctAnswer !== undefined &&
                        q.correctAnswer !== null &&
                        String(q.correctAnswer).trim() !== '') ||
                      Boolean(q.explanation && q.explanation.trim());

                    return (
                      <div
                        key={q.id}
                        className="p-4 sm:p-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-300 dark:hover:border-blue-700 transition-all shadow-xs"
                      >
                        {/* Top Metadata Row */}
                        <div className="flex items-center justify-between gap-2 mb-2.5 flex-wrap">
                          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 min-w-0 flex-wrap">
                            <span className="font-bold text-blue-600 dark:text-blue-400 tabular-nums">
                              Q{idx + 1}
                            </span>
                            <span>·</span>
                            <span className="font-semibold text-slate-700 dark:text-slate-300 truncate max-w-[240px]">
                              {q.topic}
                            </span>
                            <span>·</span>
                            <span>{TYPE_LABEL_MAP[q.type] || q.type}</span>
                            <span>·</span>
                            <span className="capitalize font-medium">{q.difficulty}</span>
                          </div>

                          {activeSavedSet && !isEditingThis && (
                            <button
                              type="button"
                              onClick={() => beginEditQuestion(q)}
                              className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                          )}
                        </div>

                        {isEditingThis && questionDraft ? (
                          /* Inline Question Editor for Saved Set */
                          <div className="space-y-3 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                              <div>
                                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                                  Topic
                                </label>
                                <input
                                  type="text"
                                  value={questionDraft.topic}
                                  onChange={(e) =>
                                    setQuestionDraft((d) => (d ? { ...d, topic: e.target.value } : d))
                                  }
                                  className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                                  Difficulty
                                </label>
                                <select
                                  value={questionDraft.difficulty}
                                  onChange={(e) =>
                                    setQuestionDraft((d) =>
                                      d ? { ...d, difficulty: e.target.value as QuestionDifficulty } : d
                                    )
                                  }
                                  className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                                >
                                  <option value="easy">Easy</option>
                                  <option value="medium">Medium</option>
                                  <option value="hard">Hard</option>
                                </select>
                              </div>
                            </div>

                            <div>
                              <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                                Question Prompt
                              </label>
                              <textarea
                                rows={2}
                                value={questionDraft.question}
                                onChange={(e) =>
                                  setQuestionDraft((d) => (d ? { ...d, question: e.target.value } : d))
                                }
                                className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                              />
                            </div>

                            {q.type === 'mcq' && (
                              <div className="space-y-2">
                                <label className="block text-[10px] font-bold uppercase text-slate-500">
                                  Options & Correct Option
                                </label>
                                {questionDraft.options.map((optVal, oIdx) => (
                                  <div key={oIdx} className="flex items-center gap-2">
                                    <input
                                      type="radio"
                                      name={`correct_${q.id}`}
                                      checked={questionDraft.correctAnswerIndex === oIdx}
                                      onChange={() =>
                                        setQuestionDraft((d) =>
                                          d ? { ...d, correctAnswerIndex: oIdx } : d
                                        )
                                      }
                                    />
                                    <span className="text-xs font-bold w-4">
                                      {String.fromCharCode(65 + oIdx)}
                                    </span>
                                    <input
                                      type="text"
                                      value={optVal}
                                      onChange={(e) =>
                                        setQuestionDraft((d) => {
                                          if (!d) return d;
                                          const next = [...d.options];
                                          next[oIdx] = e.target.value;
                                          return { ...d, options: next };
                                        })
                                      }
                                      className="flex-1 text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                                    />
                                  </div>
                                ))}
                              </div>
                            )}

                            {q.type === 'true_false' && (
                              <div>
                                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                                  Correct Answer
                                </label>
                                <select
                                  value={questionDraft.correctAnswerBool}
                                  onChange={(e) =>
                                    setQuestionDraft((d) =>
                                      d
                                        ? {
                                            ...d,
                                            correctAnswerBool: e.target.value as 'True' | 'False',
                                          }
                                        : d
                                    )
                                  }
                                  className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                                >
                                  <option value="True">True</option>
                                  <option value="False">False</option>
                                </select>
                              </div>
                            )}

                            {q.type !== 'mcq' && q.type !== 'true_false' && (
                              <div>
                                <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                                  Model Answer
                                </label>
                                <textarea
                                  rows={2}
                                  value={questionDraft.correctAnswerText}
                                  onChange={(e) =>
                                    setQuestionDraft((d) =>
                                      d ? { ...d, correctAnswerText: e.target.value } : d
                                    )
                                  }
                                  className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                                />
                              </div>
                            )}

                            <div>
                              <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                                Explanation
                              </label>
                              <textarea
                                rows={2}
                                value={questionDraft.explanation}
                                onChange={(e) =>
                                  setQuestionDraft((d) =>
                                    d ? { ...d, explanation: e.target.value } : d
                                  )
                                }
                                className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                              />
                            </div>

                            {editQuestionError && (
                              <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
                                {editQuestionError}
                              </p>
                            )}

                            <div className="flex items-center justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingQuestionId(null);
                                  setQuestionDraft(null);
                                  setEditQuestionError(null);
                                }}
                                className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={isSavingQuestionEdit}
                                onClick={() => handleSaveEditedQuestion(q)}
                                className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>{isSavingQuestionEdit ? 'Saving...' : 'Save Changes'}</span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            {/* Question Text */}
                            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-3 leading-relaxed">
                              {q.question}
                            </p>

                            {/* MCQ Options */}
                            {isMcqCard && q.options && (
                              <div className="space-y-2 mb-3">
                                {q.options.map((opt, optIdx) => {
                                  const optionLetter = String.fromCharCode(65 + optIdx);
                                  const isSelected = selectedOpt === optIdx;
                                  const isCorrectOption =
                                    q.correctAnswer !== undefined && Number(q.correctAnswer) === optIdx;

                                  let optionStyles =
                                    'border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/40 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200';

                                  if (isSelected) {
                                    optionStyles =
                                      'border-blue-500 bg-blue-50/80 dark:bg-blue-950/40 text-blue-950 dark:text-blue-100 font-medium';
                                  }

                                  if (isRevealed && q.correctAnswer !== undefined) {
                                    if (isCorrectOption) {
                                      optionStyles =
                                        'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-950 dark:text-emerald-100 font-semibold';
                                    } else if (isSelected && !isCorrectOption) {
                                      optionStyles =
                                        'border-rose-300 bg-rose-50 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200 line-through';
                                    }
                                  }

                                  return (
                                    <button
                                      key={optIdx}
                                      type="button"
                                      onClick={() =>
                                        setSelectedOptions((prev) => ({ ...prev, [q.id]: optIdx }))
                                      }
                                      className={`w-full text-left p-2.5 rounded-lg border text-xs flex items-center gap-3 transition-all cursor-pointer ${optionStyles}`}
                                    >
                                      <span
                                        className={`w-5 h-5 rounded-md flex items-center justify-center font-bold text-[11px] shrink-0 ${
                                          isSelected
                                            ? 'bg-blue-600 text-white'
                                            : 'bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                                        }`}
                                      >
                                        {optionLetter}
                                      </span>
                                      <span className="flex-1">{opt}</span>
                                      {isRevealed && q.correctAnswer !== undefined && isCorrectOption && (
                                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {/* True / False Interactive Buttons */}
                            {isTfCard && (
                              <div className="grid grid-cols-2 gap-2.5 mb-3 max-w-sm">
                                {(['True', 'False'] as const).map((val) => {
                                  const isSelected = selectedTf === val;
                                  const expected =
                                    q.correctAnswer !== undefined
                                      ? String(q.correctAnswer).trim().toLowerCase() ===
                                        val.toLowerCase()
                                      : false;

                                  let btnClass =
                                    'border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/40 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800';
                                  if (isSelected) {
                                    btnClass =
                                      'border-blue-500 bg-blue-50 dark:bg-blue-950/40 text-blue-900 dark:text-blue-100 font-semibold';
                                  }
                                  if (isRevealed && q.correctAnswer !== undefined) {
                                    if (expected) {
                                      btnClass =
                                        'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-100 font-bold';
                                    } else if (isSelected && !expected) {
                                      btnClass =
                                        'border-rose-300 bg-rose-50 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200';
                                    }
                                  }

                                  return (
                                    <button
                                      key={val}
                                      type="button"
                                      onClick={() =>
                                        setSelectedTrueFalse((prev) => ({ ...prev, [q.id]: val }))
                                      }
                                      className={`py-2 px-3 rounded-lg border text-xs flex items-center justify-center gap-2 transition-all cursor-pointer ${btnClass}`}
                                    >
                                      <span>{val}</span>
                                      {isRevealed && q.correctAnswer !== undefined && expected && (
                                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {/* Fill-in-the-blank & Open-ended Practice Input */}
                            {!isMcqCard && !isTfCard && (
                              <div className="mb-3">
                                {isFillBlankCard ? (
                                  <input
                                    type="text"
                                    value={textAttemptMap[q.id] || ''}
                                    onChange={(e) =>
                                      setTextAttemptMap((prev) => ({
                                        ...prev,
                                        [q.id]: e.target.value,
                                      }))
                                    }
                                    placeholder="Type the missing word or phrase to self-check..."
                                    className="w-full text-xs bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 text-slate-800 dark:text-slate-100 placeholder:text-slate-400"
                                  />
                                ) : (
                                  <textarea
                                    rows={2}
                                    value={textAttemptMap[q.id] || ''}
                                    onChange={(e) =>
                                      setTextAttemptMap((prev) => ({
                                        ...prev,
                                        [q.id]: e.target.value,
                                      }))
                                    }
                                    placeholder={`Optional self-test notes for this ${TYPE_LABEL_MAP[q.type] || q.type} prompt...`}
                                    className="w-full text-xs bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 text-slate-800 dark:text-slate-100 placeholder:text-slate-400"
                                  />
                                )}
                              </div>
                            )}
                          </>
                        )}

                        {/* Source Citations (Clickable -> DocumentPreviewModal) */}
                        {q.sourceReferences && q.sourceReferences.length > 0 && (
                          <div className="mb-3 space-y-1.5">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                              Verified Source References
                            </span>
                            <div className="space-y-1.5">
                              {q.sourceReferences.map((ref, rIdx) => (
                                <button
                                  key={rIdx}
                                  type="button"
                                  onClick={() => handleCitationClick(ref)}
                                  title={`Open ${ref.docName} at Page ${ref.pageStart}`}
                                  className="w-full text-left p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 hover:bg-blue-50/70 dark:hover:bg-blue-950/30 border border-slate-200 dark:border-slate-700 hover:border-blue-300 dark:hover:border-blue-700 transition-colors cursor-pointer group/cite"
                                >
                                  <div className="flex items-center justify-between gap-2 text-[11px]">
                                    <span className="font-semibold text-blue-700 dark:text-blue-400 inline-flex items-center gap-1.5 min-w-0 truncate group-hover/cite:underline">
                                      <FileText className="w-3.5 h-3.5 shrink-0" />
                                      <span className="truncate">
                                        {ref.docName} —{' '}
                                        {ref.pageEnd > ref.pageStart
                                          ? `Pages ${ref.pageStart}–${ref.pageEnd}`
                                          : `Page ${ref.pageStart}`}
                                      </span>
                                      <ExternalLink className="w-3 h-3 shrink-0 opacity-70" />
                                    </span>
                                    {ref.section && (
                                      <span className="text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                                        {ref.section}
                                      </span>
                                    )}
                                  </div>
                                  {ref.snippet && (
                                    <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300 italic line-clamp-2">
                                      "{ref.snippet}"
                                    </p>
                                  )}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Reveal Answer & Explanation Footer */}
                        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => toggleReveal(q.id)}
                            className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:text-blue-800 inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                          >
                            {isRevealed ? (
                              <>
                                <EyeOff className="w-3.5 h-3.5" />
                                <span>Hide Answer & Explanation</span>
                              </>
                            ) : (
                              <>
                                <Eye className="w-3.5 h-3.5" />
                                <span>Reveal Answer & Explanation</span>
                              </>
                            )}
                          </button>

                          {!isRevealed &&
                            ((isMcqCard && selectedOpt !== undefined) ||
                              (isTfCard && selectedTf !== undefined)) && (
                              <span className="text-[11px] text-slate-400">
                                Choice selected · Click Reveal to check
                              </span>
                            )}
                        </div>

                        {isRevealed && (
                          <div className="mt-3 p-3.5 rounded-xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800/60 text-xs space-y-1.5">
                            {!hasAnswerOrExplanation ? (
                              <p className="text-slate-600 dark:text-slate-300 italic">
                                Answer and explanation were omitted in self-test mode. Refer to the verified source citation above to review the material.
                              </p>
                            ) : (
                              <>
                                {isMcqCard && q.correctAnswer !== undefined && (
                                  <p className="font-bold text-blue-900 dark:text-blue-200">
                                    Correct Answer: Option{' '}
                                    {String.fromCharCode(65 + Number(q.correctAnswer))}
                                  </p>
                                )}
                                {isTfCard && q.correctAnswer !== undefined && (
                                  <p className="font-bold text-blue-900 dark:text-blue-200">
                                    Correct Answer: {String(q.correctAnswer)}
                                  </p>
                                )}
                                {!isMcqCard &&
                                  !isTfCard &&
                                  q.correctAnswer !== undefined &&
                                  String(q.correctAnswer).trim() !== '' && (
                                    <p className="text-slate-800 dark:text-slate-200 leading-relaxed">
                                      <strong className="text-blue-900 dark:text-blue-200">
                                        {isFillBlankCard ? 'Answer:' : 'Model Answer:'}
                                      </strong>{' '}
                                      {String(q.correctAnswer)}
                                    </p>
                                  )}
                                {q.explanation && q.explanation.trim() && (
                                  <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                                    <strong>Explanation:</strong> {q.explanation}
                                  </p>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900 rounded-b-2xl flex items-center justify-between gap-3">
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            {activeTab === 'generate' && generatedQuestions.length > 0
              ? 'Click any verified source reference above to inspect the exact PDF passage.'
              : 'All saved sets stay isolated per notebook and account.'}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
