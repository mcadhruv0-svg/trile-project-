import React from 'react';
import {
  Award,
  TrendingUp,
  HelpCircle,
  Clock,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  FileText,
  Bookmark,
  Activity,
  AlertCircle,
  RefreshCw,
  Filter,
  Loader2,
  Target,
} from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  BarChart,
  Bar,
  Cell,
  Legend,
} from 'recharts';
import {
  AnalyticsSummaryResponse,
  AnalyticsTimeframeDays,
  Notebook,
  TopicMasteryItem,
} from '../types';

interface AnalyticsViewProps {
  analytics: AnalyticsSummaryResponse | null;
  notebooks: Notebook[];
  selectedNotebookId: string;
  selectedDays: AnalyticsTimeframeDays;
  isLoading: boolean;
  error: string | null;
  onChangeFilters: (filters: { notebookId?: string; days?: AnalyticsTimeframeDays }) => void;
  onRetry: () => void;
  onGoToNotebook: (notebookId: string) => void;
  onTakePracticeExam: (notebookId?: string) => void;
  onPracticeWeakTopic: (topicItem: TopicMasteryItem) => void;
}

const QUESTION_TYPE_LABELS: Record<string, string> = {
  mcq: 'MCQ',
  true_false: 'True / False',
  fill_blank: 'Fill in the Blank',
  short: 'Short Answer',
  long: 'Long Answer',
  conceptual: 'Conceptual',
  scenario: 'Scenario-Based',
  viva: 'Viva Voce',
};

const DIFFICULTY_LABELS: Record<string, string> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
  mixed: 'Mixed',
};

function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds || 0));
  if (safe === 0) return '0s';
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatShortUtcDate(isoOrDate: string): string {
  if (!isoOrDate) return '';
  const normalized = isoOrDate.length === 10 ? `${isoOrDate}T00:00:00Z` : isoOrDate;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) return isoOrDate;
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function formatDateTimeLabel(iso: string | null | undefined): string {
  if (!iso) return 'No activity yet';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'No activity yet';
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({
  analytics,
  notebooks,
  selectedNotebookId,
  selectedDays,
  isLoading,
  error,
  onChangeFilters,
  onRetry,
  onGoToNotebook,
  onTakePracticeExam,
  onPracticeWeakTopic,
}) => {
  const ownedNotebookIds = new Set(notebooks.map((nb) => nb.id));

  // Initial loading state (no prior data yet)
  if (isLoading && !analytics) {
    return (
      <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 font-sans">
        <div className="bg-white p-6 rounded-2xl border border-slate-200/90 shadow-xs flex items-center gap-3">
          <Loader2 className="w-5 h-5 text-blue-600 animate-spin shrink-0" />
          <div>
            <h1 className="text-lg sm:text-xl font-bold text-slate-900">
              Loading Learning Analytics...
            </h1>
            <p className="text-xs text-slate-500">
              Calculating exam accuracy, topic mastery, saved question sets, and study activity from your database.
            </p>
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="bg-white p-5 rounded-2xl border border-slate-200/90 shadow-xs space-y-3 animate-pulse"
            >
              <div className="h-3 w-20 bg-slate-200 rounded" />
              <div className="h-7 w-14 bg-slate-200 rounded" />
              <div className="h-2.5 w-24 bg-slate-100 rounded" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Hard error state when no analytics data is loaded
  if (error && !analytics) {
    return (
      <div className="p-4 sm:p-6 lg:p-8 max-w-4xl mx-auto font-sans">
        <div className="bg-white p-8 rounded-2xl border border-rose-200 shadow-xs text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center mx-auto">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-slate-900">Unable to Load Learning Analytics</h2>
            <p className="text-xs sm:text-sm text-slate-600 max-w-md mx-auto">{error}</p>
          </div>
          <button
            type="button"
            onClick={onRetry}
            className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs sm:text-sm font-semibold rounded-xl inline-flex items-center gap-2 transition-colors cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Retry Loading Analytics</span>
          </button>
        </div>
      </div>
    );
  }

  if (!analytics) {
    return null;
  }

  const { overview, questionBank, scoreProgression, topicMastery, activityTrend, notebooks: nbRows } =
    analytics;

  const activeScopeLabel = analytics.filters.notebookTitle
    ? analytics.filters.notebookTitle
    : 'All Notebooks';

  const scoreChartData = scoreProgression.map((pt, idx) => ({
    ...pt,
    label: `${formatShortUtcDate(pt.date)} (#${idx + 1})`,
    shortDate: formatShortUtcDate(pt.date),
  }));

  const activityChartData = activityTrend.map((pt) => ({
    ...pt,
    shortDate: formatShortUtcDate(pt.date),
  }));

  const typeEntries = Object.entries(questionBank.byType).sort((a, b) => b[1] - a[1]);
  const difficultyEntries = ['easy', 'medium', 'hard', 'mixed']
    .filter((k) => Number(questionBank.byDifficulty[k] || 0) > 0)
    .map((k) => [k, Number(questionBank.byDifficulty[k])] as [string, number]);
  Object.entries(questionBank.byDifficulty).forEach(([k, v]) => {
    if (!['easy', 'medium', 'hard', 'mixed'].includes(k) && v > 0) {
      difficultyEntries.push([k, v]);
    }
  });

  const masteredOrModerateTopics = [...topicMastery.strong, ...topicMastery.moderate];
  const weakestTopic = topicMastery.weak[0] || null;

  const totalTrendEvents = activityTrend.reduce((acc, d) => acc + d.totalCount, 0);

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 font-sans">
      {/* Header Banner */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 bg-white p-6 rounded-2xl border border-slate-200/90 shadow-xs">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap mb-1">
            <h1 className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
              Learning Analytics & Exam Insights
            </h1>
            <span className="px-2.5 py-0.5 text-[11px] font-semibold bg-blue-50 text-blue-700 rounded-full border border-blue-200">
              {activeScopeLabel} · Last {analytics.filters.days} Days
            </span>
            {isLoading && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Updating...</span>
              </span>
            )}
          </div>
          <p className="text-xs sm:text-sm text-slate-500">
            Database-backed tracking across notebooks, indexed documents, saved question sets, and timed practice exams.
          </p>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          <button
            type="button"
            onClick={() => onTakePracticeExam(selectedNotebookId || undefined)}
            className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-semibold text-xs sm:text-sm rounded-xl shadow-sm shadow-blue-600/20 transition-all flex items-center gap-2 cursor-pointer"
          >
            <Award className="w-4 h-4" />
            <span>Launch Practice Exam</span>
          </button>
        </div>
      </div>

      {/* Filter Controls Bar */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200/90 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
            <Filter className="w-3.5 h-3.5 text-blue-600" />
            <span>Scope:</span>
          </div>
          <select
            aria-label="Filter analytics by notebook"
            value={selectedNotebookId}
            onChange={(e) => onChangeFilters({ notebookId: e.target.value, days: selectedDays })}
            className="text-xs sm:text-sm font-medium text-slate-800 bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 focus:outline-none focus:border-blue-600"
          >
            <option value="">All Notebooks ({notebooks.length})</option>
            {notebooks.map((nb) => (
              <option key={nb.id} value={nb.id}>
                {nb.title}
              </option>
            ))}
          </select>
          {selectedNotebookId && (
            <button
              type="button"
              onClick={() => onChangeFilters({ notebookId: '', days: selectedDays })}
              className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer"
            >
              Reset to All
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-slate-500">Activity Window:</span>
          <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200/70">
            {([7, 14, 30] as AnalyticsTimeframeDays[]).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => onChangeFilters({ notebookId: selectedNotebookId, days: d })}
                className={`px-3 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                  selectedDays === d
                    ? 'bg-white text-blue-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {d}d
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Inline non-blocking error banner when stale data exists */}
      {error && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-rose-50 border border-rose-200 text-rose-800 px-4 py-3 rounded-xl text-xs">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
            <span>Failed to refresh analytics: {error}</span>
          </div>
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 font-semibold text-rose-700 hover:text-rose-900 underline cursor-pointer self-start sm:self-auto"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* Overview KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
        {/* 1. Notebooks */}
        <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/90 shadow-xs">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-semibold uppercase tracking-wider">Notebooks</span>
            <BookOpen className="w-4 h-4 text-blue-600" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-slate-900 mt-2 tabular-nums">
            {overview.totalNotebooks}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            {selectedNotebookId ? 'Filtered notebook' : 'Total owned'}
          </p>
        </div>

        {/* 2. Documents & Status Counts */}
        <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/90 shadow-xs">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-semibold uppercase tracking-wider">Documents</span>
            <FileText className="w-4 h-4 text-indigo-600" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-slate-900 mt-2 tabular-nums">
            {overview.totalDocuments}
          </div>
          <p className="text-[11px] text-slate-500 mt-1 leading-snug">
            {overview.completedDocuments} completed · {overview.processingDocuments} processing ·{' '}
            {overview.failedDocuments} failed
          </p>
        </div>

        {/* 3. Saved Question Bank */}
        <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/90 shadow-xs">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-semibold uppercase tracking-wider">Saved Sets</span>
            <Bookmark className="w-4 h-4 text-amber-600" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-slate-900 mt-2 tabular-nums">
            {overview.totalSavedQuestionSets}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            {overview.totalQuestionsInSavedSets} saved question
            {overview.totalQuestionsInSavedSets === 1 ? '' : 's'}
          </p>
        </div>

        {/* 4. Exams Attempted */}
        <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/90 shadow-xs">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-semibold uppercase tracking-wider">Exams</span>
            <Award className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-slate-900 mt-2 tabular-nums">
            {overview.totalExamsAttempted}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            {overview.totalExamsAttempted > 0
              ? `Best ${overview.highestExamScore}% · Low ${overview.lowestExamScore}%`
              : 'No exams attempted'}
          </p>
        </div>

        {/* 5. Average Exam Score */}
        <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/90 shadow-xs">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-semibold uppercase tracking-wider">Avg Score</span>
            <TrendingUp className="w-4 h-4 text-blue-600" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-slate-900 mt-2 tabular-nums">
            {overview.averageExamScore !== null ? `${overview.averageExamScore}%` : '—'}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            {overview.totalExamsAttempted > 0
              ? `Across ${overview.totalExamsAttempted} exam${overview.totalExamsAttempted === 1 ? '' : 's'}`
              : 'Unavailable until 1st exam'}
          </p>
        </div>

        {/* 6. Questions Answered & Time */}
        <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/90 shadow-xs">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-[11px] font-semibold uppercase tracking-wider">Answered</span>
            <Clock className="w-4 h-4 text-slate-500" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-slate-900 mt-2 tabular-nums">
            {overview.totalQuestionsAnswered}
          </div>
          <p className="text-[11px] text-slate-500 mt-1 leading-snug">
            {overview.totalCorrectAnswers}✓ · {overview.totalIncorrectAnswers}✗ ·{' '}
            {overview.totalSkippedQuestions} skipped · {formatDuration(overview.totalExamTimeSeconds)}
          </p>
        </div>
      </div>

      {/* Charts Section: Score Progression + Topic Mastery */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Score Progression Over Time */}
        <div className="lg:col-span-7 bg-white p-5 sm:p-6 rounded-2xl border border-slate-200/90 shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900">
                Score Progression Over Time
              </h3>
              <p className="text-xs text-slate-500">
                Chronological exam percentages (0–100% full scale)
              </p>
            </div>
            {overview.totalExamsAttempted > 0 && overview.highestExamScore !== null && (
              <span className="px-2.5 py-1 text-xs font-semibold bg-blue-50 text-blue-700 rounded-full border border-blue-200">
                Best: {overview.highestExamScore}%
              </span>
            )}
          </div>

          {scoreChartData.length === 0 ? (
            <div className="h-64 sm:h-72 flex flex-col items-center justify-center text-center border border-dashed border-slate-200 rounded-xl p-6 bg-slate-50/50">
              <Award className="w-8 h-8 text-slate-400 mb-2" />
              <p className="text-sm font-semibold text-slate-700">No Timed Exams Recorded Yet</p>
              <p className="text-xs text-slate-500 max-w-sm mt-1">
                Complete a practice exam in {activeScopeLabel} to plot chronological score progression.
              </p>
            </div>
          ) : (
            <div className="h-64 sm:h-72 w-full pt-2">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={scoreChartData}>
                  <defs>
                    <linearGradient id="scoreColor" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#2563EB" stopOpacity={0.25} />
                      <stop offset="95%" stopColor="#2563EB" stopOpacity={0.0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E2E8F0" />
                  <XAxis dataKey="label" tickLine={false} tick={{ fontSize: 11, fill: '#64748B' }} />
                  <YAxis
                    domain={[0, 100]}
                    ticks={[0, 25, 50, 75, 100]}
                    tickLine={false}
                    tick={{ fontSize: 11, fill: '#64748B' }}
                    unit="%"
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0F172A',
                      borderColor: '#1E293B',
                      borderRadius: '10px',
                      color: '#FFF',
                      fontSize: '12px',
                    }}
                    formatter={(value: any, _name: any, props: any) => {
                      const p = props?.payload;
                      const detail = p
                        ? `${value}% (${p.correctCount}/${p.totalQuestions} correct, ${p.skippedCount} skipped · ${formatDuration(p.timeTakenSeconds)})`
                        : `${value}%`;
                      return [detail, p?.notebookTitle || 'Exam'];
                    }}
                    labelFormatter={(label: any, payload: any) => {
                      const rawCreated = payload?.[0]?.payload?.createdAt;
                      return rawCreated ? new Date(rawCreated).toLocaleString() : String(label);
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="score"
                    stroke="#2563EB"
                    strokeWidth={3}
                    dot={{ r: 4, fill: '#2563EB', strokeWidth: 2, stroke: '#FFFFFF' }}
                    activeDot={{ r: 6 }}
                    fillOpacity={1}
                    fill="url(#scoreColor)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Topic Accuracy Breakdown */}
        <div className="lg:col-span-5 bg-white p-5 sm:p-6 rounded-2xl border border-slate-200/90 shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900">Topic Mastery</h3>
              <p className="text-xs text-slate-500">
                Weighted accuracy across exam questions (≥75% Strong · 70–74% Moderate · &lt;70% Weak)
              </p>
            </div>
          </div>

          {topicMastery.all.length === 0 ? (
            <div className="h-64 sm:h-72 flex flex-col items-center justify-center text-center border border-dashed border-slate-200 rounded-xl p-6 bg-slate-50/50">
              <Target className="w-8 h-8 text-slate-400 mb-2" />
              <p className="text-sm font-semibold text-slate-700">No Topic Diagnostics Yet</p>
              <p className="text-xs text-slate-500 max-w-xs mt-1">
                Topic-level mastery will appear once you complete a practice exam with tagged topics.
              </p>
            </div>
          ) : (
            <div className="h-64 sm:h-72 w-full pt-2">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={topicMastery.all.slice(0, 8)} layout="vertical">
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#E2E8F0" />
                  <XAxis type="number" domain={[0, 100]} tick={{ fontSize: 11, fill: '#64748B' }} unit="%" />
                  <YAxis
                    type="category"
                    dataKey="topic"
                    width={115}
                    tick={{ fontSize: 11, fill: '#334155' }}
                    tickLine={false}
                  />
                  <Tooltip
                    formatter={(value: any, _name: any, props: any) => {
                      const p = props?.payload as TopicMasteryItem | undefined;
                      if (!p) return [`${value}%`, 'Accuracy'];
                      return [
                        `${value}% (${p.correctCount}/${p.totalQuestions} questions · ${p.examCount} exam${p.examCount === 1 ? '' : 's'})`,
                        `Status: ${p.status}`,
                      ];
                    }}
                    contentStyle={{
                      backgroundColor: '#0F172A',
                      borderRadius: '10px',
                      color: '#FFF',
                      fontSize: '12px',
                    }}
                  />
                  <Bar dataKey="accuracy" radius={[0, 4, 4, 0]}>
                    {topicMastery.all.slice(0, 8).map((entry, index) => (
                      <Cell
                        key={`cell-${entry.topic}-${index}`}
                        fill={
                          entry.status === 'strong'
                            ? '#16A34A'
                            : entry.status === 'moderate'
                            ? '#2563EB'
                            : '#E11D48'
                        }
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* Study Activity Trend & Saved Question Bank */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Daily Activity Trend */}
        <div className="lg:col-span-7 bg-white p-5 sm:p-6 rounded-2xl border border-slate-200/90 shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900 flex items-center gap-2">
                <Activity className="w-4 h-4 text-blue-600" />
                <span>Daily Study Activity ({selectedDays}-Day Window)</span>
              </h3>
              <p className="text-xs text-slate-500">
                Real UTC daily counts of exams, uploads, saved question sets, and chat messages
              </p>
            </div>
            <span className="px-2.5 py-1 text-xs font-semibold bg-slate-100 text-slate-700 rounded-full">
              {totalTrendEvents} event{totalTrendEvents === 1 ? '' : 's'}
            </span>
          </div>

          {activityChartData.length === 0 ? (
            <div className="h-60 flex flex-col items-center justify-center text-center border border-dashed border-slate-200 rounded-xl p-6 bg-slate-50/50">
              <Activity className="w-8 h-8 text-slate-400 mb-2" />
              <p className="text-sm font-semibold text-slate-700">
                No Study Activity in the Last {selectedDays} Days
              </p>
              <p className="text-xs text-slate-500 max-w-sm mt-1">
                Upload a document, ask a tutor question, save a question set, or complete an exam to see daily trends.
              </p>
            </div>
          ) : (
            <div className="h-60 w-full pt-2">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={activityChartData}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E2E8F0" />
                  <XAxis
                    dataKey="shortDate"
                    tickLine={false}
                    tick={{ fontSize: 11, fill: '#64748B' }}
                    minTickGap={16}
                  />
                  <YAxis
                    allowDecimals={false}
                    tickLine={false}
                    tick={{ fontSize: 11, fill: '#64748B' }}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0F172A',
                      borderRadius: '10px',
                      color: '#FFF',
                      fontSize: '12px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <Bar dataKey="examsCount" name="Exams" stackId="a" fill="#16A34A" />
                  <Bar dataKey="documentsCount" name="Documents" stackId="a" fill="#2563EB" />
                  <Bar dataKey="questionSetsCount" name="Saved Sets" stackId="a" fill="#D97706" />
                  <Bar
                    dataKey="chatMessagesCount"
                    name="Chat Messages"
                    stackId="a"
                    fill="#6366F1"
                    radius={[3, 3, 0, 0]}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Saved Question Bank Stats */}
        <div className="lg:col-span-5 bg-white p-5 sm:p-6 rounded-2xl border border-slate-200/90 shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900 flex items-center gap-2">
                <HelpCircle className="w-4 h-4 text-amber-600" />
                <span>Saved Question Bank</span>
              </h3>
              <p className="text-xs text-slate-500">
                Tracks persisted question sets only (unsaved previews excluded)
              </p>
            </div>
            <span className="px-2.5 py-1 text-xs font-semibold bg-amber-50 text-amber-800 rounded-full border border-amber-200 tabular-nums">
              {questionBank.savedSetCount} set{questionBank.savedSetCount === 1 ? '' : 's'} ·{' '}
              {questionBank.totalSavedQuestions}Q
            </span>
          </div>

          {questionBank.savedSetCount === 0 ? (
            <div className="h-60 flex flex-col items-center justify-center text-center border border-dashed border-slate-200 rounded-xl p-6 bg-slate-50/50">
              <Bookmark className="w-8 h-8 text-slate-400 mb-2" />
              <p className="text-sm font-semibold text-slate-700">No Saved Question Sets Yet</p>
              <p className="text-xs text-slate-500 max-w-xs mt-1">
                Generate questions in a notebook workspace and click Save Set to build your study bank.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                  By Question Type
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {typeEntries.map(([typeKey, count]) => (
                    <div
                      key={typeKey}
                      className="flex items-center justify-between px-3 py-2 rounded-xl bg-slate-50 border border-slate-200/70 text-xs"
                    >
                      <span className="font-medium text-slate-700">
                        {QUESTION_TYPE_LABELS[typeKey] || typeKey}
                      </span>
                      <span className="font-bold text-slate-900 tabular-nums">{count}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                  By Difficulty
                </p>
                <div className="flex items-center gap-2 flex-wrap">
                  {difficultyEntries.map(([diffKey, count]) => (
                    <span
                      key={diffKey}
                      className="px-3 py-1.5 rounded-xl bg-blue-50/70 border border-blue-200/70 text-xs font-semibold text-blue-900 tabular-nums"
                    >
                      {DIFFICULTY_LABELS[diffKey] || diffKey}: {count}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Weak Topics vs Strong & Moderate Topics Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Weak Topics (< 70%) */}
        <div className="bg-white p-5 sm:p-6 rounded-2xl border border-slate-200/90 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm sm:text-base font-bold text-slate-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-500" />
              <span>Weak Topics (&lt; 70% Accuracy)</span>
            </h3>
            <span className="text-[11px] font-bold text-rose-700 bg-rose-50 px-2.5 py-0.5 rounded-full border border-rose-200">
              {topicMastery.weak.length} Topic{topicMastery.weak.length === 1 ? '' : 's'}
            </span>
          </div>

          {topicMastery.weak.length === 0 ? (
            <div className="p-6 rounded-xl border border-dashed border-slate-200 bg-slate-50/50 text-center space-y-1">
              <p className="text-xs font-semibold text-slate-700">
                {overview.totalExamsAttempted === 0
                  ? 'No weak topics identified yet'
                  : 'No weak topics below 70% accuracy'}
              </p>
              <p className="text-[11px] text-slate-500">
                {overview.totalExamsAttempted === 0
                  ? 'Complete a timed exam to diagnose topics that need review.'
                  : 'All tracked exam topics currently score 70% or higher.'}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {topicMastery.weak.map((item) => {
                const targetNbId = item.notebookIds.find((id) => ownedNotebookIds.has(id));
                const notebookLabel = item.notebookTitles.join(', ') || 'Notebook';
                return (
                  <div
                    key={item.topic}
                    className="p-4 rounded-xl border border-rose-100 bg-rose-50/40 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-bold">
                      <span className="text-slate-900">{item.topic}</span>
                      <span className="text-rose-700 bg-rose-100 px-2 py-0.5 rounded tabular-nums shrink-0">
                        {item.accuracy}% ({item.correctCount}/{item.totalQuestions})
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-600">
                      Tested across {item.examCount} exam{item.examCount === 1 ? '' : 's'} in{' '}
                      <span className="font-medium text-slate-800">{notebookLabel}</span>.
                    </p>
                    <div className="pt-1 flex items-center justify-between gap-2 flex-wrap text-[11px]">
                      {targetNbId ? (
                        <button
                          type="button"
                          onClick={() => onGoToNotebook(targetNbId)}
                          className="text-slate-600 hover:text-blue-600 font-semibold hover:underline inline-flex items-center gap-1 cursor-pointer"
                        >
                          <span>Open Notebook</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      ) : (
                        <span className="text-slate-400">Notebook unavailable</span>
                      )}
                      <button
                        type="button"
                        onClick={() => onPracticeWeakTopic(item)}
                        className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <Target className="w-3 h-3" />
                        <span>Practice Topic</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Strong & Moderate Topics (>= 70%) */}
        <div className="bg-white p-5 sm:p-6 rounded-2xl border border-slate-200/90 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm sm:text-base font-bold text-slate-900 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>Strong & Moderate Topics (≥ 70%)</span>
            </h3>
            <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200">
              {topicMastery.strong.length} Strong · {topicMastery.moderate.length} Moderate
            </span>
          </div>

          {masteredOrModerateTopics.length === 0 ? (
            <div className="p-6 rounded-xl border border-dashed border-slate-200 bg-slate-50/50 text-center space-y-1">
              <p className="text-xs font-semibold text-slate-700">No strong or moderate topics yet</p>
              <p className="text-[11px] text-slate-500">
                Topics scoring 70–74% (Moderate) and ≥75% (Strong) appear here after exams.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {masteredOrModerateTopics.map((item) => {
                const isStrong = item.status === 'strong';
                const targetNbId = item.notebookIds.find((id) => ownedNotebookIds.has(id));
                const notebookLabel = item.notebookTitles.join(', ') || 'Notebook';
                return (
                  <div
                    key={item.topic}
                    className={`p-4 rounded-xl border space-y-1.5 ${
                      isStrong
                        ? 'border-emerald-100 bg-emerald-50/40'
                        : 'border-blue-100 bg-blue-50/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-bold">
                      <span className="text-slate-900">{item.topic}</span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] uppercase tracking-wider ${
                            isStrong
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-blue-100 text-blue-800'
                          }`}
                        >
                          {isStrong ? 'Strong' : 'Moderate'}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded tabular-nums ${
                            isStrong
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-blue-100 text-blue-800'
                          }`}
                        >
                          {item.accuracy}% ({item.correctCount}/{item.totalQuestions})
                        </span>
                      </div>
                    </div>
                    <div className="pt-1 flex items-center justify-between text-[11px] text-slate-500">
                      <span>
                        {notebookLabel} · {item.examCount} exam{item.examCount === 1 ? '' : 's'}
                      </span>
                      {targetNbId && (
                        <button
                          type="button"
                          onClick={() => onGoToNotebook(targetNbId)}
                          className="text-blue-600 font-semibold hover:underline inline-flex items-center gap-1 cursor-pointer"
                        >
                          <span>Open Notebook</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Per-Notebook Breakdown */}
      <div className="bg-white p-5 sm:p-6 rounded-2xl border border-slate-200/90 shadow-xs space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div>
            <h3 className="text-sm sm:text-base font-bold text-slate-900">Notebook Breakdown</h3>
            <p className="text-xs text-slate-500">
              Document status counts, saved question bank totals, chat activity, and exam scores per notebook
            </p>
          </div>
          <span className="text-xs font-semibold text-slate-500">
            Showing {nbRows.length} notebook{nbRows.length === 1 ? '' : 's'}
          </span>
        </div>

        {nbRows.length === 0 ? (
          <div className="p-6 rounded-xl border border-dashed border-slate-200 bg-slate-50/50 text-center text-xs text-slate-500">
            No notebooks available for the current filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-400">
                  <th className="py-2.5 pr-4 font-semibold">Notebook</th>
                  <th className="py-2.5 px-3 font-semibold">Documents (Ready / Proc / Fail)</th>
                  <th className="py-2.5 px-3 font-semibold">Saved Bank</th>
                  <th className="py-2.5 px-3 font-semibold">Chats</th>
                  <th className="py-2.5 px-3 font-semibold">Exams</th>
                  <th className="py-2.5 px-3 font-semibold">Avg / Best</th>
                  <th className="py-2.5 pl-3 font-semibold text-right">Latest Activity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {nbRows.map((nb) => (
                  <tr key={nb.notebookId} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-3 pr-4">
                      <button
                        type="button"
                        onClick={() => onGoToNotebook(nb.notebookId)}
                        className="font-bold text-slate-900 hover:text-blue-600 text-left cursor-pointer"
                      >
                        {nb.title}
                      </button>
                      {nb.code && <div className="text-[11px] text-slate-400 font-mono">{nb.code}</div>}
                    </td>
                    <td className="py-3 px-3 tabular-nums text-slate-700">
                      <span className="font-semibold text-slate-900">{nb.totalDocuments}</span>{' '}
                      <span className="text-slate-500">
                        ({nb.completedDocuments} / {nb.processingDocuments} / {nb.failedDocuments})
                      </span>
                    </td>
                    <td className="py-3 px-3 tabular-nums text-slate-700">
                      {nb.savedQuestionSetCount} set{nb.savedQuestionSetCount === 1 ? '' : 's'} ·{' '}
                      {nb.savedQuestionCount}Q
                    </td>
                    <td className="py-3 px-3 tabular-nums text-slate-700">{nb.chatMessageCount}</td>
                    <td className="py-3 px-3 tabular-nums text-slate-700">{nb.examCount}</td>
                    <td className="py-3 px-3 tabular-nums font-semibold text-slate-900">
                      {nb.averageScore !== null ? `${nb.averageScore}%` : '—'}{' '}
                      <span className="text-slate-400 font-normal">
                        / {nb.highestScore !== null ? `${nb.highestScore}%` : '—'}
                      </span>
                    </td>
                    <td className="py-3 pl-3 text-right text-slate-500 whitespace-nowrap">
                      {formatDateTimeLabel(nb.latestActivityAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Targeted Weak-Topic Practice Banner */}
      <div className="p-6 rounded-2xl bg-blue-900 text-white shadow-md flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-blue-200 flex items-center gap-1.5">
            <Target className="w-4 h-4 text-blue-300" />
            <span>Targeted Weak-Topic Practice</span>
          </h4>
          {weakestTopic ? (
            <>
              <p className="text-sm text-blue-50 leading-relaxed max-w-2xl">
                Lowest accuracy topic is <strong>{weakestTopic.topic}</strong> at{' '}
                <strong>{weakestTopic.accuracy}%</strong> ({weakestTopic.correctCount}/
                {weakestTopic.totalQuestions} correct in{' '}
                {weakestTopic.notebookTitles.join(', ') || 'your notebook'}).
              </p>
              {topicMastery.weak.length > 1 && (
                <div className="flex items-center gap-1.5 flex-wrap pt-1">
                  <span className="text-[11px] text-blue-200">Choose topic:</span>
                  {topicMastery.weak.map((wt) => (
                    <button
                      key={wt.topic}
                      type="button"
                      onClick={() => onPracticeWeakTopic(wt)}
                      className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[11px] font-semibold transition-colors cursor-pointer"
                    >
                      {wt.topic} ({wt.accuracy}%)
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <p className="text-sm text-blue-50 leading-relaxed max-w-2xl">
              {overview.totalExamsAttempted === 0
                ? 'No weak topics identified yet. Complete a timed practice exam to unlock targeted weak-topic question generation.'
                : `All ${topicMastery.all.length} tracked topic${topicMastery.all.length === 1 ? '' : 's'} are currently at 70% accuracy or higher.`}
            </p>
          )}
        </div>

        {weakestTopic ? (
          <button
            type="button"
            onClick={() => onPracticeWeakTopic(weakestTopic)}
            className="px-5 py-2.5 rounded-xl bg-white text-blue-900 hover:bg-blue-50 font-bold text-xs sm:text-sm shrink-0 transition-colors shadow-xs cursor-pointer"
          >
            Practice Weak Topics Now
          </button>
        ) : (
          <button
            type="button"
            disabled
            title="No weak topics below 70% accuracy available yet"
            className="px-5 py-2.5 rounded-xl bg-white/20 text-blue-100 font-semibold text-xs sm:text-sm shrink-0 cursor-not-allowed"
          >
            No Weak Topics Yet
          </button>
        )}
      </div>
    </div>
  );
};
