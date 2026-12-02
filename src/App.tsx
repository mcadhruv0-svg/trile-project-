import React, { useState, useEffect, useRef } from 'react';
import {
  StudentProfile,
  Notebook,
  DocumentItem,
  PracticeQuestion,
  QuestionGeneratorPrefill,
  QuestionSetRecord,
  QuestionSourceReference,
  ExamResult,
  ExamSessionContext,
  RecentActivityItem,
  AnalyticsSummaryResponse,
  AnalyticsTimeframeDays,
  TopicMasteryItem,
} from './types';
import { apiService, isQuestionSetExamEligible, normalizeExamQuestion } from './services/apiService';
import { Toast, ToastState } from './components/Toast';
import { Navbar } from './components/Navbar';
import { Sidebar } from './components/Sidebar';
import { LandingPage } from './components/LandingPage';
import { AuthPages } from './components/AuthPages';
import { DashboardView } from './components/DashboardView';
import { NotebookWorkspace } from './components/NotebookWorkspace';
import { AnalyticsView } from './components/AnalyticsView';
import { SettingsView } from './components/SettingsView';

// Modals
import { CreateNotebookModal } from './components/CreateNotebookModal';
import { PDFUploaderModal } from './components/PDFUploaderModal';
import { SmartSummaryModal } from './components/SmartSummaryModal';
import { QuestionGeneratorModal } from './components/QuestionGeneratorModal';
import { ExamModal } from './components/ExamModal';
import { ExamResultModal } from './components/ExamResultModal';
import { DocumentPreviewModal } from './components/DocumentPreviewModal';
import { DeleteNotebookModal } from './components/DeleteNotebookModal';
import { RecentActivityView } from './components/RecentActivityView';
import { NotebooksView } from './components/NotebooksView';

type AppView = 'landing' | 'auth' | 'dashboard' | 'workspace' | 'analytics' | 'settings' | 'recent' | 'notebooks';

export default function App() {
  // App state
  const [isInitializingAuth, setIsInitializingAuth] = useState<boolean>(true);
  const [profile, setProfile] = useState<StudentProfile | null>(() => apiService.getProfile());
  const [currentView, setCurrentView] = useState<AppView>('auth');
  const [notebooks, setNotebooks] = useState<Notebook[]>(() => apiService.getNotebooks());
  const [activeNotebookId, setActiveNotebookId] = useState<string>('');
  const [recentActivity, setRecentActivity] = useState<RecentActivityItem[]>(() =>
    apiService.getRecentActivity()
  );
  const [analyticsData, setAnalyticsData] = useState<AnalyticsSummaryResponse | null>(() =>
    apiService.getCachedAnalytics()
  );
  const [globalAnalytics, setGlobalAnalytics] = useState<AnalyticsSummaryResponse | null>(() =>
    apiService.getCachedAnalytics()
  );
  const [analyticsFilters, setAnalyticsFilters] = useState<{
    notebookId: string;
    days: AnalyticsTimeframeDays;
  }>({
    notebookId: '',
    days: 30,
  });
  const [isLoadingAnalytics, setIsLoadingAnalytics] = useState<boolean>(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);

  const analyticsRequestIdRef = useRef<number>(0);
  const analyticsAbortControllerRef = useRef<AbortController | null>(null);
  const analyticsFiltersRef = useRef<{ notebookId: string; days: AnalyticsTimeframeDays }>(
    analyticsFilters
  );
  analyticsFiltersRef.current = analyticsFilters;

  const cancelPendingAnalytics = () => {
    analyticsRequestIdRef.current += 1;
    if (analyticsAbortControllerRef.current) {
      analyticsAbortControllerRef.current.abort();
      analyticsAbortControllerRef.current = null;
    }
    setIsLoadingAnalytics(false);
  };

  const loadAnalytics = async (
    nextFilters?: { notebookId?: string; days?: AnalyticsTimeframeDays },
    options?: { silent?: boolean }
  ) => {
    if (!apiService.isAuthenticated()) {
      cancelPendingAnalytics();
      setAnalyticsData(null);
      setAnalyticsError(null);
      return;
    }

    const targetFilters = {
      notebookId:
        nextFilters?.notebookId !== undefined
          ? nextFilters.notebookId
          : analyticsFiltersRef.current.notebookId,
      days:
        nextFilters?.days !== undefined
          ? nextFilters.days
          : analyticsFiltersRef.current.days,
    };

    analyticsRequestIdRef.current += 1;
    const reqId = analyticsRequestIdRef.current;

    if (analyticsAbortControllerRef.current) {
      analyticsAbortControllerRef.current.abort();
    }
    const controller = new AbortController();
    analyticsAbortControllerRef.current = controller;

    if (!options?.silent) {
      setIsLoadingAnalytics(true);
    }
    setAnalyticsError(null);

    try {
      const result = await apiService.fetchAnalytics(
        {
          notebookId: targetFilters.notebookId || undefined,
          days: targetFilters.days,
        },
        controller.signal
      );
      if (reqId !== analyticsRequestIdRef.current) return;
      setAnalyticsData(result);
      if (!result.filters.notebookId) {
        setGlobalAnalytics(result);
      }
      setAnalyticsError(null);
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      if (reqId !== analyticsRequestIdRef.current) return;
      setAnalyticsError(err?.message || 'Failed to load learning analytics.');
    } finally {
      if (reqId === analyticsRequestIdRef.current) {
        analyticsAbortControllerRef.current = null;
        setIsLoadingAnalytics(false);
      }
    }
  };

  useEffect(() => {
    let mounted = true;
    const syncStateFromService = (prof: StudentProfile | null) => {
      if (!mounted) return;
      setProfile(prof);
      if (prof) {
        const list = apiService.getNotebooks();
        setNotebooks(list);
        setActiveNotebookId((prev) =>
          prev && list.some((n) => n.id === prev) ? prev : list[0]?.id || ''
        );
        setRecentActivity(apiService.getRecentActivity());
        const cachedAnalytics = apiService.getCachedAnalytics();
        if (cachedAnalytics) {
          setAnalyticsFilters({ notebookId: '', days: 30 });
          setAnalyticsData(cachedAnalytics);
          setGlobalAnalytics(cachedAnalytics);
          setAnalyticsError(null);
          setIsLoadingAnalytics(false);
        } else {
          void loadAnalytics({ notebookId: '', days: 30 });
        }
        setCurrentView((prev) => (prev === 'auth' || prev === 'landing' ? 'dashboard' : prev));
      } else {
        cancelPendingAnalytics();
        setNotebooks([]);
        setActiveNotebookId('');
        setRecentActivity([]);
        setAnalyticsFilters({ notebookId: '', days: 30 });
        setAnalyticsData(null);
        setGlobalAnalytics(null);
        setAnalyticsError(null);
        setCurrentView((prev) => (prev === 'landing' ? 'landing' : 'auth'));
      }
    };

    apiService
      .initializeSession()
      .then((restoredProfile) => {
        syncStateFromService(restoredProfile);
      })
      .finally(() => {
        if (mounted) setIsInitializingAuth(false);
      });

    const unsubscribe = apiService.subscribeToAuthChanges((updatedProfile) => {
      syncStateFromService(updatedProfile);
    });

    return () => {
      mounted = false;
      unsubscribe();
      if (analyticsAbortControllerRef.current) {
        analyticsAbortControllerRef.current.abort();
      }
    };
  }, []);

  // Theme state
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('study_ai_theme');
      if (saved === 'dark' || saved === 'light') return saved;
      if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch {
      // fallback
    }
    return 'light';
  });

  useEffect(() => {
    try {
      localStorage.setItem('study_ai_theme', theme);
    } catch {
      // ignore
    }
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
      document.documentElement.style.colorScheme = 'dark';
    } else {
      document.documentElement.classList.remove('dark');
      document.documentElement.style.colorScheme = 'light';
    }
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  // Navigation / UI State
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');

  // Modal States
  const [isCreateNotebookOpen, setIsCreateNotebookOpen] = useState(false);
  const [notebookToDelete, setNotebookToDelete] = useState<Notebook | null>(null);
  const [isDeletingNotebook, setIsDeletingNotebook] = useState(false);
  const [isPDFUploaderOpen, setIsPDFUploaderOpen] = useState(false);
  const [isSmartNotesOpen, setIsSmartNotesOpen] = useState(false);
  const [isQuestionGenOpen, setIsQuestionGenOpen] = useState(false);
  const [isExamOpen, setIsExamOpen] = useState(false);
  const [isGeneratingExam, setIsGeneratingExam] = useState(false);
  const [isExamResultOpen, setIsExamResultOpen] = useState(false);
  const [isDocPreviewOpen, setIsDocPreviewOpen] = useState(false);

  // Active modal payload data
  const [activeExamContext, setActiveExamContext] = useState<ExamSessionContext | null>(null);
  const [lastCompletedExamContext, setLastCompletedExamContext] = useState<ExamSessionContext | null>(null);
  const [isSubmittingExam, setIsSubmittingExam] = useState(false);
  const [examResult, setExamResult] = useState<ExamResult | null>(null);
  const [previewDoc, setPreviewDoc] = useState<DocumentItem | null>(null);
  const [previewTargetPage, setPreviewTargetPage] = useState<number | undefined>(undefined);
  const [previewTargetSnippet, setPreviewTargetSnippet] = useState<string | undefined>(undefined);
  const [selectedQuestionSet, setSelectedQuestionSet] = useState<QuestionSetRecord | null>(null);
  const [questionGenPrefill, setQuestionGenPrefill] = useState<QuestionGeneratorPrefill | null>(null);
  const [questionSetsRefreshKey, setQuestionSetsRefreshKey] = useState<number>(0);

  // Toast notification state
  const [toast, setToast] = useState<ToastState>({
    isOpen: false,
    message: '',
    type: 'success',
  });

  const showToast = (message: string, type: 'success' | 'error' | 'info' = 'success') => {
    setToast({
      isOpen: true,
      message,
      type,
    });
  };

  const closeToast = () => {
    setToast((prev) => ({ ...prev, isOpen: false }));
  };

  // Find active notebook
  const activeNotebook = notebooks.find((nb) => nb.id === activeNotebookId) || notebooks[0];

  // Refresh local data from service (without firing analytics during background doc polling)
  const refreshNotebooks = () => {
    const fresh = apiService.getNotebooks();
    setNotebooks(fresh);
    setRecentActivity(apiService.getRecentActivity());
  };

  const refreshAnalyticsSilent = () => {
    void loadAnalytics(analyticsFiltersRef.current, { silent: Boolean(analyticsData) });
    if (analyticsFiltersRef.current.notebookId) {
      apiService
        .fetchAnalytics({ days: 30 })
        .then((globalRes) => {
          setGlobalAnalytics(globalRes);
        })
        .catch(() => {});
    }
  };

  const handleChangeAnalyticsFilters = (filters: {
    notebookId?: string;
    days?: AnalyticsTimeframeDays;
  }) => {
    const next = {
      notebookId:
        filters.notebookId !== undefined ? filters.notebookId : analyticsFiltersRef.current.notebookId,
      days: filters.days !== undefined ? filters.days : analyticsFiltersRef.current.days,
    };
    setAnalyticsFilters(next);
    void loadAnalytics(next);
  };

  const handlePracticeWeakTopic = (topicItem: TopicMasteryItem) => {
    const targetNotebook =
      notebooks.find((n) => topicItem.notebookIds.includes(n.id)) ||
      notebooks.find((n) =>
        topicItem.notebookTitles.some(
          (title) => title.trim().toLowerCase() === n.title.trim().toLowerCase()
        )
      ) ||
      (analyticsFiltersRef.current.notebookId
        ? notebooks.find((n) => n.id === analyticsFiltersRef.current.notebookId)
        : undefined);

    if (!targetNotebook) {
      showToast(
        'The notebook associated with this weak topic is no longer available.',
        'error'
      );
      return;
    }

    const hasReadyDoc = targetNotebook.documents.some(
      (d) => d.status === 'COMPLETED' || d.status === 'ready'
    );
    if (!hasReadyDoc) {
      setActiveNotebookId(targetNotebook.id);
      setCurrentView('workspace');
      showToast(
        'Upload or finish indexing a document in this notebook before generating targeted practice.',
        'info'
      );
      return;
    }

    setActiveNotebookId(targetNotebook.id);
    setSelectedQuestionSet(null);
    setQuestionGenPrefill({
      topic: topicItem.topic,
      documentIds: [],
      nonce: Date.now(),
    });
    setCurrentView('workspace');
    setIsQuestionGenOpen(true);
  };

  // Navigation Handlers
  const handleNavigate = (page: string) => {
    if (page === 'login') {
      setAuthMode('login');
      setCurrentView('auth');
    } else if (page === 'register') {
      setAuthMode('register');
      setCurrentView('auth');
    } else if (page === 'auth') {
      setAuthMode('login');
      setCurrentView('auth');
    } else if (page === 'notebooks') {
      setCurrentView('notebooks');
    } else if (page === 'recent') {
      setCurrentView('recent');
    } else if (page === 'dashboard' || page === 'analytics' || page === 'settings' || page === 'landing') {
      setCurrentView(page as AppView);
    } else if (page === 'workspace') {
      setCurrentView('workspace');
    }
  };

  const handleOpenNotebook = (id: string) => {
    setSelectedQuestionSet(null);
    setActiveNotebookId(id);
    setCurrentView('workspace');
  };

  // Auth Handlers
  const handleAuthSuccess = (newProfile: StudentProfile) => {
    const alreadyOnDashboard = currentView === 'dashboard' && profile?.id === newProfile.id;
    setProfile(newProfile);
    const userNotebooks = apiService.getNotebooks();
    setNotebooks(userNotebooks);
    setActiveNotebookId((prev) =>
      prev && userNotebooks.some((n) => n.id === prev) ? prev : userNotebooks[0]?.id || ''
    );
    setRecentActivity(apiService.getRecentActivity());
    const cachedAnalytics = apiService.getCachedAnalytics();
    setAnalyticsFilters({ notebookId: '', days: 30 });
    if (cachedAnalytics) {
      setAnalyticsData(cachedAnalytics);
      setGlobalAnalytics(cachedAnalytics);
      setAnalyticsError(null);
      setIsLoadingAnalytics(false);
    } else {
      void loadAnalytics({ notebookId: '', days: 30 });
    }
    setCurrentView('dashboard');
    if (!alreadyOnDashboard) {
      showToast(`Welcome, ${newProfile.name}!`);
    }
  };

  const handleLogout = async () => {
    cancelPendingAnalytics();
    await apiService.logout();
    setProfile(null);
    setNotebooks([]);
    setActiveNotebookId('');
    setRecentActivity([]);
    setAnalyticsFilters({ notebookId: '', days: 30 });
    setAnalyticsData(null);
    setGlobalAnalytics(null);
    setAnalyticsError(null);
    setAuthMode('login');
    setCurrentView('auth');
    showToast('Logged out successfully. Sign in anytime to access your dashboard.', 'info');
  };

  // Notebook creation
  const handleCreateNotebook = async (title: string, description: string, code?: string) => {
    try {
      const newNb = await apiService.createNotebook(title, description, code);
      refreshNotebooks();
      refreshAnalyticsSilent();
      setActiveNotebookId(newNb.id);
      setIsCreateNotebookOpen(false);
      setCurrentView('workspace');
      showToast(`Notebook "${title}" created successfully`);
    } catch (err: any) {
      showToast(err?.message || 'Failed to create notebook.', 'error');
    }
  };

  // PDF Upload completed
  const handleUploadComplete = (newDoc: DocumentItem) => {
    refreshNotebooks();
    refreshAnalyticsSilent();
    setIsPDFUploaderOpen(false);
    showToast(`"${newDoc.name}" ingested and indexed into knowledge base`);
  };

  // Document Delete
  const handleDeleteDocument = async (docId: string) => {
    if (!activeNotebook) return;
    try {
      await apiService.deleteDocumentFromBackend(docId, activeNotebook.id);
      await apiService.fetchRecentActivity().catch(() => {});
      refreshNotebooks();
      refreshAnalyticsSilent();
      showToast('Document removed from knowledge base', 'info');
    } catch (err: any) {
      showToast(err?.message || 'Failed to remove document.', 'error');
    }
  };

  // Notebook Delete Prompt & Confirmation
  const handlePromptDeleteNotebook = (notebookId: string) => {
    const target = notebooks.find((nb) => nb.id === notebookId);
    if (target) {
      setNotebookToDelete(target);
    }
  };

  const handleConfirmDeleteNotebook = async (notebookId: string) => {
    setIsDeletingNotebook(true);
    try {
      const target = notebooks.find((nb) => nb.id === notebookId);
      await apiService.deleteNotebook(notebookId);

      const updatedNotebooks = apiService.getNotebooks();
      setNotebooks(updatedNotebooks);
      setRecentActivity(apiService.getRecentActivity());

      const deletedWasFiltered = analyticsFiltersRef.current.notebookId === notebookId;
      const nextFilterNotebookId = deletedWasFiltered ? '' : analyticsFiltersRef.current.notebookId;
      if (deletedWasFiltered) {
        setAnalyticsFilters((prev) => ({ ...prev, notebookId: '' }));
      }
      setAnalyticsData((prev) => {
        if (!prev) return null;
        if (prev.filters.notebookId === notebookId) return null;
        return {
          ...prev,
          notebooks: prev.notebooks.filter((nb) => nb.notebookId !== notebookId),
          scoreProgression: prev.scoreProgression.filter((pt) => pt.notebookId !== notebookId),
        };
      });
      setGlobalAnalytics((prev) => {
        if (!prev) return null;
        return {
          ...prev,
          notebooks: prev.notebooks.filter((nb) => nb.notebookId !== notebookId),
          scoreProgression: prev.scoreProgression.filter((pt) => pt.notebookId !== notebookId),
        };
      });
      void loadAnalytics(
        { notebookId: nextFilterNotebookId, days: analyticsFiltersRef.current.days },
        { silent: !deletedWasFiltered && Boolean(analyticsData) }
      );
      if (nextFilterNotebookId) {
        apiService
          .fetchAnalytics({ days: 30 })
          .then((globalRes) => {
            setGlobalAnalytics(globalRes);
          })
          .catch(() => {});
      }

      if (activeNotebookId === notebookId) {
        if (updatedNotebooks.length > 0) {
          setActiveNotebookId(updatedNotebooks[0].id);
        } else {
          setActiveNotebookId('');
          setCurrentView('dashboard');
        }
      }

      setNotebookToDelete(null);
      showToast(
        `Notebook "${target?.title || 'Course'}" and study data removed`,
        'info'
      );
    } catch (err: any) {
      showToast(err?.message || 'Failed to delete notebook.', 'error');
    } finally {
      setIsDeletingNotebook(false);
    }
  };

  // Clear All Data Handler
  const handleClearAllData = async () => {
    try {
      cancelPendingAnalytics();
      await apiService.clearAllData();
      setProfile(null);
      setNotebooks([]);
      setActiveNotebookId('');
      setRecentActivity([]);
      setAnalyticsFilters({ notebookId: '', days: 30 });
      setAnalyticsData(null);
      setGlobalAnalytics(null);
      setAnalyticsError(null);
      setCurrentView('auth');
      showToast('All account notebooks, documents, vectors, and exams have been wiped.', 'info');
    } catch (err: any) {
      showToast(err?.message || 'Failed to clear account data.', 'error');
    }
  };

  // Document Preview
  const handlePreviewDocument = (doc: DocumentItem, targetPage?: number, targetSnippet?: string) => {
    setPreviewDoc(doc);
    setPreviewTargetPage(targetPage);
    setPreviewTargetSnippet(targetSnippet);
    setIsDocPreviewOpen(true);
  };

  // Smart Summary Trigger
  const handleOpenSmartNotes = () => {
    if (!activeNotebook) return;
    setIsSmartNotesOpen(true);
  };

  // Exam Trigger
  const handleStartExam = async (notebookId?: string) => {
    if (isGeneratingExam) return;

    const targetId = notebookId || activeNotebookId || notebooks[0]?.id || '';
    const targetNotebook = notebooks.find((nb) => nb.id === targetId);

    if (!targetNotebook) {
      showToast('Create a notebook and upload documents before starting an exam.', 'info');
      return;
    }

    const hasIndexedDocs = targetNotebook.documents.some((doc) => doc.status === 'COMPLETED');
    if (!hasIndexedDocs) {
      showToast(
        'Upload and index at least one document in this notebook before starting an exam.',
        'error'
      );
      return;
    }

    setActiveNotebookId(targetId);
    setIsGeneratingExam(true);
    showToast('Generating exam questions from your notebook...', 'info');

    try {
      const result = await apiService.generatePracticeQuestions({
        notebookId: targetId,
        questionType: 'mcq',
        difficulty: 'medium',
        count: 10,
        topic: 'All Topics',
      });

      const validQuestions = (result.questions || [])
        .map((q) => normalizeExamQuestion(q))
        .filter((q) => isQuestionSetExamEligible([q]).eligible);

      if (validQuestions.length === 0) {
        showToast(
          'Could not generate valid multiple-choice exam questions from this notebook.',
          'error'
        );
        return;
      }

      setActiveExamContext({
        notebookId: targetNotebook.id,
        notebookTitle: targetNotebook.title,
        questions: validQuestions,
        sourceDocumentIds: (result.sourceDocuments || []).map((d) => d.id),
        topic: 'All Topics',
        isQuickQuiz: true,
      });
      setIsExamOpen(true);
    } catch (err: any) {
      showToast(
        err?.message || 'Failed to generate practice exam questions. Please try again.',
        'error'
      );
    } finally {
      setIsGeneratingExam(false);
    }
  };

  const handleStartExamWithCustomQuestions = (
    questions: PracticeQuestion[],
    meta?: {
      sourceDocumentIds?: string[];
      sourceQuestionSetId?: string;
      topic?: string;
    }
  ) => {
    if (!activeNotebook) {
      showToast('Select a notebook before starting a timed exam.', 'error');
      return;
    }
    const eligibility = isQuestionSetExamEligible(questions);
    if (!eligibility.eligible) {
      showToast(
        eligibility.reason || 'Only MCQ and True/False sets with answers can be taken as timed exams.',
        'error'
      );
      return;
    }

    setActiveExamContext({
      notebookId: activeNotebook.id,
      notebookTitle: activeNotebook.title,
      questions: questions.map((q) => normalizeExamQuestion(q)),
      sourceDocumentIds: meta?.sourceDocumentIds || [],
      sourceQuestionSetId: meta?.sourceQuestionSetId,
      topic: meta?.topic,
      isQuickQuiz: false,
    });
    setIsExamOpen(true);
  };

  const handleStartExamFromSavedSet = (setItem: QuestionSetRecord) => {
    const targetNotebook = notebooks.find((nb) => nb.id === setItem.notebookId) || activeNotebook;
    if (!targetNotebook) {
      showToast('Notebook not found for this saved question set.', 'error');
      return;
    }
    const eligibility = isQuestionSetExamEligible(setItem.questions || []);
    if (!eligibility.eligible) {
      showToast(
        eligibility.reason || 'This saved set cannot be launched as a timed exam.',
        'error'
      );
      return;
    }

    setActiveExamContext({
      notebookId: targetNotebook.id,
      notebookTitle: targetNotebook.title,
      questions: (setItem.questions || []).map((q) => normalizeExamQuestion(q)),
      sourceDocumentIds: setItem.sourceDocumentIds || [],
      sourceQuestionSetId: setItem.id,
      topic: setItem.topic,
      isQuickQuiz: false,
    });
    setIsExamOpen(true);
  };

  const handlePreviewExamSource = (ref: QuestionSourceReference) => {
    const targetNbId = lastCompletedExamContext?.notebookId || examResult?.notebookId || activeNotebookId;
    const nb = notebooks.find((n) => n.id === targetNbId);
    const docs = nb?.documents || [];
    const matchedDoc =
      (ref.documentId ? docs.find((d) => d.id === ref.documentId) : undefined) ||
      docs.find((d) => d.name.trim().toLowerCase() === (ref.docName || '').trim().toLowerCase());

    if (!matchedDoc) {
      showToast(
        `Source document "${ref.docName}" is no longer available in this notebook.`,
        'info'
      );
      return;
    }
    handlePreviewDocument(matchedDoc, ref.pageStart, ref.snippet);
  };

  const handleSubmitExam = async (answers: Record<number, number>, timeTakenSeconds: number) => {
    if (!activeExamContext || isSubmittingExam) return;
    setIsSubmittingExam(true);
    try {
      const result = await apiService.submitExam(
        activeExamContext.notebookId,
        activeExamContext.questions,
        answers,
        timeTakenSeconds
      );
      setExamResult(result);
      setLastCompletedExamContext(activeExamContext);
      setIsExamOpen(false);
      setActiveExamContext(null);
      setIsExamResultOpen(true);
      refreshNotebooks();
      refreshAnalyticsSilent();
    } catch (err: any) {
      showToast(
        err?.message || 'Failed to save exam result. You can retry submitting without losing your answers.',
        'error'
      );
    } finally {
      setIsSubmittingExam(false);
    }
  };

  // Profile update
  const handleUpdateProfile = async (updated: Partial<StudentProfile>) => {
    try {
      const updatedProf = await apiService.updateProfile(updated);
      setProfile(updatedProf);
      showToast('Profile settings saved');
    } catch (err: any) {
      showToast(err?.message || 'Failed to save profile settings.', 'error');
    }
  };

  if (isInitializingAuth) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#090D16] flex items-center justify-center p-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="w-10 h-10 rounded-full border-3 border-blue-200 border-t-[#2563EB] animate-spin" />
          <p className="text-sm font-semibold text-slate-700 dark:text-slate-300">
            Restoring your StudyAI session...
          </p>
        </div>
      </div>
    );
  }

  // If in landing mode
  if (currentView === 'landing') {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-[#090D16] text-slate-900 dark:text-slate-100">
        <Navbar
          activePage="landing"
          onNavigate={handleNavigate}
          profile={profile}
          onLogout={handleLogout}
          theme={theme}
          onToggleTheme={toggleTheme}
        />
        <LandingPage
          onGetStarted={() => {
            setAuthMode('register');
            setCurrentView('auth');
          }}
          onViewDemo={() => {
            setAuthMode('login');
            setCurrentView('auth');
          }}
          onSignIn={() => {
            setAuthMode('login');
            setCurrentView('auth');
          }}
          onOpenLogin={() => {
            setAuthMode('login');
            setCurrentView('auth');
          }}
        />
        <Toast
          isOpen={toast.isOpen}
          message={toast.message}
          type={toast.type}
          onClose={closeToast}
        />
      </div>
    );
  }

  // If in auth mode or not logged in
  if (currentView === 'auth' || !profile) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-[#090D16] text-slate-900 dark:text-slate-100">
        <Navbar
          activePage="auth"
          onNavigate={handleNavigate}
          profile={profile}
          onLogout={handleLogout}
          theme={theme}
          onToggleTheme={toggleTheme}
        />
        <AuthPages
          initialMode={authMode}
          onSuccess={handleAuthSuccess}
          onAuthSuccess={handleAuthSuccess}
          onBackToLanding={() => setCurrentView('landing')}
        />
        <Toast
          isOpen={toast.isOpen}
          message={toast.message}
          type={toast.type}
          onClose={closeToast}
        />
      </div>
    );
  }

  // Student authenticated view (Dashboard, Workspace, Analytics, Settings)
  return (
    <div className="flex h-screen w-full bg-[#F8FAFC] dark:bg-[#090D16] font-sans antialiased text-[#0F172A] dark:text-slate-100 overflow-hidden">
      {/* Sidebar (Left Persistent on Desktop / Drawer on Mobile) */}
      <Sidebar
        activePage={currentView}
        onNavigate={handleNavigate}
        notebooks={notebooks}
        activeNotebookId={activeNotebookId}
        onSelectNotebook={handleOpenNotebook}
        onCreateNotebook={() => setIsCreateNotebookOpen(true)}
        onDeleteNotebook={handlePromptDeleteNotebook}
        isOpen={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        isCollapsed={isSidebarCollapsed}
        onToggleCollapse={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
        profile={profile}
        onLogout={handleLogout}
        theme={theme}
        onToggleTheme={toggleTheme}
      />

      {/* Main Content Column (Navbar + View Canvas) */}
      <div className="flex flex-1 flex-col overflow-hidden min-w-0">
        {/* Top Navbar */}
        <Navbar
          activePage={currentView}
          activeNotebookTitle={currentView === 'workspace' ? activeNotebook?.title : undefined}
          onNavigate={handleNavigate}
          onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
          profile={profile}
          onLogout={handleLogout}
          theme={theme}
          onToggleTheme={toggleTheme}
        />

        {/* Dynamic Page Content */}
        <main className="flex-1 overflow-y-auto">
          {currentView === 'dashboard' && profile && (
            <DashboardView
              profile={profile}
              notebooks={notebooks}
              analytics={
                analyticsData && !analyticsData.filters.notebookId
                  ? analyticsData
                  : globalAnalytics
              }
              isLoadingAnalytics={isLoadingAnalytics && !globalAnalytics}
              analyticsError={analyticsFilters.notebookId ? null : analyticsError}
              onRetryAnalytics={() => void loadAnalytics({ notebookId: '', days: 30 })}
              onOpenNotebook={handleOpenNotebook}
              onCreateNotebook={() => setIsCreateNotebookOpen(true)}
              onOpenAnalytics={() => setCurrentView('analytics')}
              onStartExam={handleStartExam}
              onDeleteNotebook={handlePromptDeleteNotebook}
              onClearAllData={handleClearAllData}
            />
          )}

          {currentView === 'notebooks' && (
            <NotebooksView
              notebooks={notebooks}
              onOpenNotebook={handleOpenNotebook}
              onCreateNotebook={() => setIsCreateNotebookOpen(true)}
              onStartExam={handleStartExam}
              onDeleteNotebook={handlePromptDeleteNotebook}
            />
          )}

          {currentView === 'workspace' && activeNotebook && (
            <NotebookWorkspace
              notebook={activeNotebook}
              onOpenUploadModal={() => setIsPDFUploaderOpen(true)}
              onOpenSmartNotes={handleOpenSmartNotes}
              onOpenQuestionGen={() => {
                setSelectedQuestionSet(null);
                setQuestionGenPrefill(null);
                setIsQuestionGenOpen(true);
              }}
              onOpenSavedQuestionSet={(setItem) => {
                setSelectedQuestionSet(setItem);
                setQuestionGenPrefill(null);
                setIsQuestionGenOpen(true);
              }}
              onStartExamFromSavedSet={handleStartExamFromSavedSet}
              questionSetsRefreshKey={questionSetsRefreshKey}
              onQuestionSetsChanged={refreshAnalyticsSilent}
              onDocumentProcessingSettled={() => {
                void apiService.fetchRecentActivity().catch(() => {});
                refreshNotebooks();
                refreshAnalyticsSilent();
              }}
              onChatActivityChanged={refreshAnalyticsSilent}
              onStartExam={() => handleStartExam(activeNotebook.id)}
              onOpenAnalytics={() => setCurrentView('analytics')}
              onDeleteDocument={handleDeleteDocument}
              onPreviewDocument={handlePreviewDocument}
              onRefreshNotebooks={refreshNotebooks}
              onShowToast={showToast}
              onDeleteNotebook={handlePromptDeleteNotebook}
              onBackToNotebooks={() => setCurrentView('notebooks')}
            />
          )}

          {currentView === 'analytics' && (
            <AnalyticsView
              analytics={analyticsData}
              notebooks={notebooks}
              selectedNotebookId={analyticsFilters.notebookId}
              selectedDays={analyticsFilters.days}
              isLoading={isLoadingAnalytics}
              error={analyticsError}
              onChangeFilters={handleChangeAnalyticsFilters}
              onRetry={() => void loadAnalytics(analyticsFiltersRef.current)}
              onGoToNotebook={handleOpenNotebook}
              onTakePracticeExam={(targetNbId) =>
                handleStartExam(targetNbId || analyticsFilters.notebookId || activeNotebookId || notebooks[0]?.id)
              }
              onPracticeWeakTopic={handlePracticeWeakTopic}
            />
          )}

          {currentView === 'recent' && (
            <RecentActivityView
              activity={recentActivity}
              notebooks={notebooks}
              onOpenNotebook={handleOpenNotebook}
              onClearRecent={async () => {
                try {
                  await apiService.clearRecentActivity();
                  setRecentActivity([]);
                  showToast('Recent activity timeline cleared', 'info');
                } catch (err: any) {
                  showToast(err?.message || 'Failed to clear recent activity.', 'error');
                }
              }}
              onStartExam={handleStartExam}
            />
          )}

          {currentView === 'settings' && profile && (
            <SettingsView
              profile={profile}
              onUpdateProfile={handleUpdateProfile}
              onLogout={handleLogout}
              theme={theme}
              onSetTheme={setTheme}
              onClearAllData={handleClearAllData}
            />
          )}
        </main>
      </div>

      {/* ================= MODALS ================= */}

      {/* Create Notebook Modal */}
      <CreateNotebookModal
        isOpen={isCreateNotebookOpen}
        onClose={() => setIsCreateNotebookOpen(false)}
        onCreate={(data) => handleCreateNotebook(data.title, data.description || '', data.code)}
        onCreateNotebook={handleCreateNotebook}
      />

      {/* PDF Uploader Modal */}
      <PDFUploaderModal
        isOpen={isPDFUploaderOpen}
        notebookId={activeNotebook?.id || ''}
        notebookTitle={activeNotebook?.title || 'Notebook'}
        onClose={() => setIsPDFUploaderOpen(false)}
        onUploadComplete={handleUploadComplete}
      />

      {/* Upgraded Smart Summary Modal (Section A: Chat Summary & Section B: Per-PDF Summaries) */}
      {activeNotebook && (
        <SmartSummaryModal
          isOpen={isSmartNotesOpen}
          onClose={() => setIsSmartNotesOpen(false)}
          notebook={activeNotebook}
          onOpenUploadModal={() => setIsPDFUploaderOpen(true)}
          onShowToast={showToast}
        />
      )}

      {/* Question Generator Modal */}
      <QuestionGeneratorModal
        isOpen={isQuestionGenOpen}
        onClose={() => {
          setIsQuestionGenOpen(false);
          setSelectedQuestionSet(null);
          setQuestionGenPrefill(null);
        }}
        notebookId={activeNotebook?.id || ''}
        notebookTitle={activeNotebook?.title || 'Notebook'}
        documents={activeNotebook?.documents || []}
        initialQuestionSet={selectedQuestionSet}
        prefillContext={questionGenPrefill}
        onQuestionSetsChanged={() => {
          setQuestionSetsRefreshKey((k) => k + 1);
          refreshAnalyticsSilent();
        }}
        onPreviewDocument={handlePreviewDocument}
        onShowToast={showToast}
        onStartExamWithQuestions={handleStartExamWithCustomQuestions}
      />

      {/* Timed Practice Exam Modal */}
      <ExamModal
        isOpen={isExamOpen && Boolean(activeExamContext)}
        onClose={() => {
          if (!isSubmittingExam) {
            setIsExamOpen(false);
            setActiveExamContext(null);
          }
        }}
        notebookId={activeExamContext?.notebookId || ''}
        notebookTitle={activeExamContext?.notebookTitle || 'Course'}
        questions={activeExamContext?.questions || []}
        isSubmitting={isSubmittingExam}
        onSubmitExam={handleSubmitExam}
      />

      {/* Exam Result Modal */}
      <ExamResultModal
        isOpen={isExamResultOpen}
        result={examResult}
        onClose={() => setIsExamResultOpen(false)}
        onPreviewSource={handlePreviewExamSource}
        onReviewWeakTopics={() => {
          const targetNotebookId =
            lastCompletedExamContext?.notebookId || examResult?.notebookId || activeNotebookId;
          if (targetNotebookId) {
            setActiveNotebookId(targetNotebookId);
          }
          setSelectedQuestionSet(null);
          setQuestionGenPrefill({
            topic: examResult?.weakTopics?.[0] || '',
            documentIds: lastCompletedExamContext?.sourceDocumentIds || [],
            nonce: Date.now(),
          });
          setIsExamResultOpen(false);
          setIsQuestionGenOpen(true);
        }}
        onRetakeExam={() => {
          setIsExamResultOpen(false);
          if (
            lastCompletedExamContext &&
            !lastCompletedExamContext.isQuickQuiz &&
            lastCompletedExamContext.questions.length > 0
          ) {
            setActiveExamContext({ ...lastCompletedExamContext });
            setIsExamOpen(true);
            return;
          }
          handleStartExam(lastCompletedExamContext?.notebookId || examResult?.notebookId || activeNotebookId);
        }}
      />

      {/* Document Preview Modal */}
      <DocumentPreviewModal
        isOpen={isDocPreviewOpen}
        document={previewDoc}
        targetPage={previewTargetPage}
        targetSnippet={previewTargetSnippet}
        onClose={() => {
          setIsDocPreviewOpen(false);
          setPreviewTargetPage(undefined);
          setPreviewTargetSnippet(undefined);
        }}
      />

      {/* Delete Student Notebook Confirmation Modal */}
      <DeleteNotebookModal
        isOpen={Boolean(notebookToDelete)}
        notebook={notebookToDelete}
        onClose={() => setNotebookToDelete(null)}
        onConfirmDelete={handleConfirmDeleteNotebook}
        isDeleting={isDeletingNotebook}
      />

      {/* Notification Toast */}
      <Toast
        isOpen={toast.isOpen}
        message={toast.message}
        type={toast.type}
        onClose={closeToast}
      />
    </div>
  );
}
