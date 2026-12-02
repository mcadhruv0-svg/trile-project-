export type DocumentStatus =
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
  | 'FAILED';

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
  failedOcrPages?: Array<{ pageNumber: number; error: string }>;
}

export interface UserProfileRecord {
  id: string;
  email: string;
  name: string;
  avatar: string;
  degree: string;
  semester: string;
  university: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface NotebookRecord {
  id: string;
  userId: string;
  title: string;
  code: string;
  description: string;
  iconName: string;
  accentColor: string;
  progress: number;
  lastStudied: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DocumentRecord {
  id: string;
  userId: string;
  notebookId: string;
  originalFileName: string;
  storageFileName: string;
  storagePath: string;
  mimeType: string;
  fileSize: number;
  fileHash?: string;
  uploadDate: string;
  status: DocumentStatus;
  currentStage: string;
  progress: number;
  message: string;
  processedPages: number;
  totalPages: number;
  chunkCount: number;
  error: string | null;
  metrics?: DocumentMetrics;
}

export interface ExtractedPage {
  pageNumber: number;
  rawText: string;
  charCount: number;
  extractionMethod: 'text' | 'ocr';
  unreadable?: boolean;
  ocrError?: string;
}

export interface CleanedPage {
  pageNumber: number;
  cleanedText: string;
  extractionMethod: 'text' | 'ocr';
  headings: string[];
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

export interface VectorEntry {
  id: string;
  documentId: string;
  userId: string;
  notebookId: string;
  vector: number[];
  text: string;
  metadata: {
    pageStart: number;
    pageEnd: number;
    section: string;
    heading: string;
    extractionMethod: 'text' | 'ocr';
    sourceDocName: string;
  };
}

export interface RetrievalResult {
  chunk: DocumentChunk;
  score: number;
}

export interface GroundedCitation {
  documentId: string;
  docName: string;
  pageStart: number;
  pageEnd: number;
  section: string;
  snippet: string;
  score: number;
}

export type GroundingStatus = 'grounded' | 'partial' | 'unsupported' | 'insufficient';

export type AnswerMode = 'general' | 'document' | 'combined';

export type AnswerScope = 'auto' | 'sources' | 'general';

export interface RAGAnswerResponse {
  answer: string;
  isGrounded: boolean;
  sources: GroundedCitation[];
  retrievalScore: number;
  documentId?: string;
  insufficientInfo?: boolean;
  groundingStatus?: GroundingStatus;
  answerMode?: AnswerMode;
}

export interface DocumentSummaryRecord {
  documentId: string;
  notebookId: string;
  userId?: string;
  originalFileName: string;
  summary: string;
  pageCount: number;
  fileSize?: string;
  generatedAt: string;
  sourceChunkCount?: number;
}

export interface ChatSummaryRecord {
  notebookId: string;
  userId: string;
  summary: string;
  generatedAt: string;
  messageCount: number;
  lastMessageId?: string;
}

export interface ChatMessageRecord {
  id: string;
  userId: string;
  notebookId: string;
  sender: 'user' | 'ai';
  text: string;
  timestamp: string;
  sourceReferences?: Array<{
    documentId?: string;
    docName: string;
    page: number;
    pageEnd?: number;
    section?: string;
    snippet: string;
    score?: number;
  }>;
  isGrounded?: boolean;
  retrievalScore?: number;
  insufficientInfo?: boolean;
  createdAt?: string;
}

export type ProcessingJobStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface ProcessingJobRecord {
  id: string;
  documentId: string;
  userId: string;
  notebookId: string;
  status: ProcessingJobStatus;
  provider: 'qstash' | 'inline' | 'local';
  qstashMessageId?: string | null;
  attempts: number;
  maxAttempts: number;
  lastError?: string | null;
  lockedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ExamResultRecord {
  examId: string;
  userId: string;
  notebookId: string;
  notebookTitle: string;
  totalQuestions: number;
  correctCount: number;
  incorrectCount: number;
  skippedCount: number;
  percentage: number;
  timeTakenSeconds: number;
  topicPerformance: any[];
  strongTopics: string[];
  weakTopics: string[];
  recommendation: string;
  reviewQuestions: any[];
  createdAt?: string;
}

export interface RecentActivityRecord {
  id: string;
  userId: string;
  type: 'exam' | 'note' | 'document' | 'chat';
  title: string;
  subtitle: string;
  timestamp: string;
  score?: string;
  notebookTitle: string;
  createdAt?: string;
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

export interface GeneratedQuestionItem {
  id: string;
  topic: string;
  type: QuestionType;
  difficulty: QuestionDifficulty;
  question: string;
  options?: string[];
  correctAnswer?: number | string | boolean;
  explanation?: string;
  sourceReferences?: QuestionSourceReference[];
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
  questions: GeneratedQuestionItem[];
  createdAt?: string;
  updatedAt?: string;
}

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
    days: 7 | 14 | 30;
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

