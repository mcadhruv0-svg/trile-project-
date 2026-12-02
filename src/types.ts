export interface StudentProfile {
  id: string;
  name: string;
  email: string;
  avatar?: string;
  degree: string;
  semester: string;
  university: string;
}

export type DocumentProcessingStage =
  | 'UPLOADING'
  | 'UPLOADED'
  | 'PROCESSING'
  | 'EXTRACTING'
  | 'OCR'
  | 'CLEANING'
  | 'CHUNKING'
  | 'EMBEDDING'
  | 'INDEXING'
  | 'COMPLETED'
  | 'FAILED'
  | 'ready'
  | 'uploading'
  | 'extracting'
  | 'indexing'
  | 'error';

export interface DocumentMetrics {
  fileSize: number;
  pageCount: number;
  extractionDurationMs: number;
  ocrPagesCount: number;
  extractedChars: number;
  chunkCount: number;
  skippedChunks: number;
  embeddingCount: number;
  indexingDurationMs: number;
  totalDurationMs: number;
}

export interface DocumentItem {
  id: string;
  notebookId: string;
  name: string;
  size: string;
  pages: number;
  processedPages?: number;
  uploadDate: string;
  status: DocumentProcessingStage;
  extractedChunksCount: number;
  previewSnippet?: string;
  currentStage?: string;
  progress?: number;
  message?: string;
  error?: string | null;
  metrics?: DocumentMetrics;
}

export interface Notebook {
  id: string;
  title: string;
  code: string;
  description: string;
  iconName: string;
  accentColor: string;
  documentsCount: number;
  progress: number;
  lastStudied: string;
  documents: DocumentItem[];
}

export interface DocumentChunk {
  id: string;
  documentId: string;
  userId: string;
  notebookId: string;
  chunkIndex: number;
  pageStart: number;
  pageEnd: number;
  section: string;
  heading: string;
  text: string;
  tokenEstimate: number;
  extractionMethod: 'text' | 'ocr';
  sourceDocName: string;
}

export interface SourceReference {
  documentId?: string;
  docName: string;
  page: number;
  pageEnd?: number;
  section?: string;
  snippet: string;
  score?: number;
}

export interface ChatMessage {
  id: string;
  notebookId: string;
  sender: 'user' | 'ai';
  text: string;
  timestamp: string;
  sourceReferences?: SourceReference[];
  isGrounded?: boolean;
  retrievalScore?: number;
  insufficientInfo?: boolean;
  createdAt?: string;
  persistenceStatus?: 'saving' | 'saved' | 'failed';
  persistenceError?: string;
  answerMode?: 'general' | 'document' | 'combined';
}

export interface ConceptItem {
  title: string;
  description: string;
}

export interface ImportantPoint {
  point: string;
  category: string;
}

export interface EasyExplanation {
  concept: string;
  analogy: string;
}

export interface ExamFocusTopic {
  topic: string;
  importance: 'Critical' | 'High' | 'Medium';
  tip: string;
}

export interface SmartNote {
  id: string;
  notebookId: string;
  title: string;
  chapterSummary: string;
  importantConcepts: ConceptItem[];
  importantPoints: ImportantPoint[];
  easyExplanation: EasyExplanation[];
  examFocus: ExamFocusTopic[];
  generatedAt: string;
}

export interface NotebookChatSummary {
  notebookId: string;
  notebookTitle: string;
  summary: string;
  generatedAt: string;
  messageCount: number;
  hasChat: boolean;
}

export interface DocumentSummary {
  documentId: string;
  notebookId: string;
  fileName: string;
  summary: string;
  generatedAt: string;
  pageCount: number;
  fileSize?: string;
  status: 'idle' | 'generating' | 'completed' | 'error';
  error?: string;
}

export type QuestionType =
  | 'mcq'
  | 'true_false'
  | 'fill_blank'
  | 'short'
  | 'long'
  | 'conceptual'
  | 'scenario'
  | 'viva';

export type QuestionDifficulty = 'easy' | 'medium' | 'hard';
export type QuestionDifficultyFilter = QuestionDifficulty | 'mixed';

export interface QuestionSourceReference {
  documentId: string;
  docName: string;
  pageStart: number;
  pageEnd: number;
  section: string;
  snippet: string;
}

export interface PracticeQuestion {
  id: string;
  topic: string;
  type: QuestionType;
  difficulty: QuestionDifficulty;
  question: string;
  options?: string[];
  correctAnswer?: number | string | boolean;
  explanation?: string;
  sourceReferences?: QuestionSourceReference[];
  revealed?: boolean;
}

export interface QuestionSetRecord {
  id: string;
  userId: string;
  notebookId: string;
  title: string;
  sourceDocumentIds: string[];
  sourceDocumentNames: string[];
  topic: string;
  questionType: QuestionType;
  difficulty: QuestionDifficultyFilter;
  includeAnswers: boolean;
  questionCount: number;
  questions: PracticeQuestion[];
  createdAt?: string;
  updatedAt?: string;
}

export interface ExamState {
  examId: string;
  notebookId: string;
  title: string;
  durationSeconds: number;
  timeRemaining: number;
  questions: PracticeQuestion[];
  userAnswers: Record<number, number>;
  flaggedQuestions: Record<number, boolean>;
  status: 'in_progress' | 'completed';
  startTime: string;
}

export interface TopicPerformance {
  topic: string;
  score: number;
  total: number;
  percentage: number;
  status: 'strong' | 'weak' | 'moderate';
}

export interface ExamResult {
  examId: string;
  notebookId: string;
  notebookTitle: string;
  totalQuestions: number;
  correctCount: number;
  incorrectCount: number;
  skippedCount: number;
  percentage: number;
  timeTakenSeconds: number;
  topicPerformance: TopicPerformance[];
  strongTopics: string[];
  weakTopics: string[];
  recommendation: string;
  reviewQuestions: {
    question: PracticeQuestion;
    selectedOption?: number;
    isCorrect: boolean;
  }[];
}

export interface ExamSessionContext {
  notebookId: string;
  notebookTitle: string;
  questions: PracticeQuestion[];
  sourceDocumentIds: string[];
  sourceQuestionSetId?: string;
  topic?: string;
  isQuickQuiz: boolean;
}

export interface QuestionGeneratorPrefill {
  topic?: string;
  documentIds?: string[];
  nonce: number;
}

export interface RecentActivityItem {
  id: string;
  type: 'exam' | 'note' | 'document' | 'chat';
  title: string;
  subtitle: string;
  timestamp: string;
  score?: string;
  notebookTitle: string;
  createdAt?: string;
}

export type AnalyticsTimeframeDays = 7 | 14 | 30;

export interface QuestionBankStats {
  savedSetCount: number;
  totalSavedQuestions: number;
  byType: Record<string, number>;
  byDifficulty: Record<string, number>;
}

export interface ScoreTrendPoint {
  examId: string;
  date: string;
  createdAt: string;
  notebookId: string;
  notebookTitle: string;
  score: number;
  correctCount: number;
  incorrectCount: number;
  skippedCount: number;
  totalQuestions: number;
  timeTakenSeconds: number;
}

export interface TopicMasteryItem {
  topic: string;
  correctCount: number;
  totalQuestions: number;
  accuracy: number;
  examCount: number;
  status: 'strong' | 'moderate' | 'weak';
  notebookIds: string[];
  notebookTitles: string[];
}

export interface ActivityTrendPoint {
  date: string;
  totalCount: number;
  examsCount: number;
  documentsCount: number;
  questionSetsCount: number;
  chatMessagesCount: number;
}

export interface NotebookAnalyticsItem {
  notebookId: string;
  title: string;
  code: string;
  totalDocuments: number;
  completedDocuments: number;
  failedDocuments: number;
  processingDocuments: number;
  savedQuestionSetCount: number;
  savedQuestionCount: number;
  chatMessageCount: number;
  examCount: number;
  averageScore: number | null;
  highestScore: number | null;
  latestActivityAt: string | null;
}

export interface AnalyticsOverviewStats {
  totalNotebooks: number;
  totalDocuments: number;
  completedDocuments: number;
  failedDocuments: number;
  processingDocuments: number;
  totalSavedQuestionSets: number;
  totalQuestionsInSavedSets: number;
  totalExamsAttempted: number;
  averageExamScore: number | null;
  highestExamScore: number | null;
  lowestExamScore: number | null;
  totalQuestionsAnswered: number;
  totalCorrectAnswers: number;
  totalIncorrectAnswers: number;
  totalSkippedQuestions: number;
  totalExamTimeSeconds: number;
}

export interface AnalyticsSummaryResponse {
  filters: {
    notebookId: string | null;
    notebookTitle: string | null;
    days: AnalyticsTimeframeDays;
  };
  overview: AnalyticsOverviewStats;
  questionBank: QuestionBankStats;
  scoreProgression: ScoreTrendPoint[];
  topicMastery: {
    all: TopicMasteryItem[];
    strong: TopicMasteryItem[];
    moderate: TopicMasteryItem[];
    weak: TopicMasteryItem[];
  };
  activityTrend: ActivityTrendPoint[];
  notebooks: NotebookAnalyticsItem[];
  generatedAt: string;
}
