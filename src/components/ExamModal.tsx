import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  Clock,
  ChevronLeft,
  ChevronRight,
  Flag,
  CheckCircle2,
  AlertTriangle,
  Award,
  Loader2,
} from 'lucide-react';
import { PracticeQuestion } from '../types';
import { normalizeExamQuestion } from '../services/apiService';

interface ExamModalProps {
  isOpen: boolean;
  onClose: () => void;
  notebookId: string;
  notebookTitle: string;
  questions: PracticeQuestion[];
  isSubmitting?: boolean;
  onSubmitExam: (answers: Record<number, number>, timeTakenSeconds: number) => void | Promise<void>;
}

export const ExamModal: React.FC<ExamModalProps> = ({
  isOpen,
  onClose,
  notebookId: _notebookId,
  notebookTitle,
  questions,
  isSubmitting = false,
  onSubmitExam,
}) => {
  const normalizedQuestions = useMemo(
    () => questions.map((q) => normalizeExamQuestion(q)),
    [questions]
  );

  const [currentIndex, setCurrentIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<number, number>>({});
  const [flagged, setFlagged] = useState<Record<number, boolean>>({});
  const totalDuration = 15 * 60; // 15:00
  const [secondsRemaining, setSecondsRemaining] = useState(totalDuration);
  const [showConfirmModal, setShowConfirmModal] = useState(false);

  const answersRef = useRef<Record<number, number>>({});
  const secondsRemainingRef = useRef<number>(totalDuration);
  const submitLockRef = useRef<boolean>(false);

  // Reset exam state whenever modal opens with a question set
  useEffect(() => {
    if (!isOpen) {
      submitLockRef.current = false;
      return;
    }
    setCurrentIndex(0);
    setAnswers({});
    answersRef.current = {};
    setFlagged({});
    setSecondsRemaining(totalDuration);
    secondsRemainingRef.current = totalDuration;
    setShowConfirmModal(false);
    submitLockRef.current = false;
  }, [isOpen, normalizedQuestions]);

  // Allow retry if parent submission failed and cleared isSubmitting while keeping modal open
  useEffect(() => {
    if (!isSubmitting) {
      submitLockRef.current = false;
    }
  }, [isSubmitting]);

  // Keep refs in sync with latest answers & secondsRemaining
  useEffect(() => {
    answersRef.current = answers;
  }, [answers]);

  useEffect(() => {
    secondsRemainingRef.current = secondsRemaining;
  }, [secondsRemaining]);

  const executeSubmit = () => {
    if (submitLockRef.current || isSubmitting) return;
    submitLockRef.current = true;
    setShowConfirmModal(false);
    const timeTaken = Math.max(1, totalDuration - secondsRemainingRef.current);
    onSubmitExam({ ...answersRef.current }, timeTaken);
  };

  // Pure countdown timer interval (no side-effects inside state updater)
  useEffect(() => {
    if (!isOpen || normalizedQuestions.length === 0 || isSubmitting) return;

    const interval = setInterval(() => {
      setSecondsRemaining((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [isOpen, normalizedQuestions.length, isSubmitting]);

  // Auto-submit once countdown reaches zero, reading latest answers from ref
  useEffect(() => {
    if (
      isOpen &&
      normalizedQuestions.length > 0 &&
      secondsRemaining === 0 &&
      !isSubmitting &&
      !submitLockRef.current
    ) {
      executeSubmit();
    }
  }, [secondsRemaining, isOpen, normalizedQuestions.length, isSubmitting]);

  if (!isOpen || normalizedQuestions.length === 0) return null;

  const currentQ = normalizedQuestions[currentIndex] || normalizedQuestions[0];
  const answeredCount = Object.keys(answers).length;
  const unansweredCount = normalizedQuestions.length - answeredCount;

  const formatTimer = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const handleSelectOption = (optIdx: number) => {
    if (isSubmitting || submitLockRef.current) return;
    setAnswers((prev) => {
      const next = { ...prev, [currentIndex]: optIdx };
      answersRef.current = next;
      return next;
    });
  };

  const toggleFlag = () => {
    if (isSubmitting) return;
    setFlagged((prev) => ({
      ...prev,
      [currentIndex]: !prev[currentIndex],
    }));
  };

  const isLowTime = secondsRemaining <= 120; // 2 minutes
  const isTrueFalseQuestion = currentQ.type === 'true_false';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-900/70 backdrop-blur-xs">
      <div className="relative bg-white rounded-2xl max-w-4xl w-full max-h-[96vh] flex flex-col shadow-2xl border border-slate-200 z-10 animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-200 bg-slate-50/90 rounded-t-2xl flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-xs">
              <Award className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base sm:text-lg font-bold text-slate-900 leading-tight">
                {notebookTitle} Practice Test
              </h3>
              <p className="text-xs text-slate-500">
                Question <span className="font-semibold text-slate-800">{currentIndex + 1}</span> of{' '}
                <span className="font-semibold text-slate-800">{normalizedQuestions.length}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            {/* Timer */}
            <div
              className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg border font-mono text-xs sm:text-sm font-bold ${
                isLowTime
                  ? 'bg-rose-50 text-rose-700 border-rose-300 animate-pulse'
                  : 'bg-white text-slate-700 border-slate-300'
              }`}
            >
              <Clock className="w-4 h-4 text-blue-600" />
              <span>{formatTimer(secondsRemaining)}</span>
            </div>

            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setShowConfirmModal(true)}
              className="px-3.5 py-1.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg shadow-sm transition-all inline-flex items-center gap-1.5 cursor-pointer"
            >
              {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{isSubmitting ? 'Submitting...' : 'Submit Exam'}</span>
            </button>

            <button
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
              title="Close Test"
              className="p-1.5 text-slate-400 hover:text-slate-600 disabled:opacity-40 rounded-lg hover:bg-slate-200 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Progress Bar */}
        <div className="w-full bg-slate-100 h-1.5">
          <div
            className="bg-blue-600 h-1.5 transition-all duration-300"
            style={{ width: `${((currentIndex + 1) / normalizedQuestions.length) * 100}%` }}
          />
        </div>

        {/* Body Container */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-8 flex flex-col justify-between">
          <div className="max-w-2xl mx-auto w-full space-y-6">
            {/* Question Top Tags */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 bg-blue-100 text-blue-800 rounded-md text-xs font-semibold">
                  Topic: {currentQ.topic}
                </span>
                <span className="text-xs text-slate-500 font-medium">
                  {isTrueFalseQuestion ? 'True / False' : 'Single Choice MCQ'}
                </span>
              </div>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={toggleFlag}
                className={`px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
                  flagged[currentIndex]
                    ? 'bg-amber-100 text-amber-800 border border-amber-300 font-semibold'
                    : 'text-slate-500 hover:bg-slate-100 border border-slate-200'
                }`}
              >
                <Flag className="w-3.5 h-3.5" />
                <span>{flagged[currentIndex] ? 'Flagged for Review' : 'Flag Question'}</span>
              </button>
            </div>

            {/* Question Prompt */}
            <h4 className="text-base sm:text-lg font-bold text-slate-900 leading-snug">
              {currentQ.question}
            </h4>

            {/* Answer Options (MCQ or True/False) */}
            <div className={isTrueFalseQuestion ? 'grid grid-cols-1 sm:grid-cols-2 gap-3' : 'space-y-3'}>
              {currentQ.options?.map((opt, optIdx) => {
                const isSelected = answers[currentIndex] === optIdx;
                const badgeLabel = isTrueFalseQuestion
                  ? opt.trim().toLowerCase().startsWith('t')
                    ? 'T'
                    : 'F'
                  : String.fromCharCode(65 + optIdx);

                return (
                  <button
                    key={optIdx}
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => handleSelectOption(optIdx)}
                    className={`w-full text-left p-4 rounded-xl border text-sm flex items-center gap-3.5 transition-all cursor-pointer disabled:opacity-70 ${
                      isSelected
                        ? 'border-2 border-blue-600 bg-blue-50/70 text-blue-950 font-semibold shadow-xs'
                        : 'border-slate-200 hover:border-slate-300 bg-white hover:bg-slate-50/50 text-slate-800'
                    }`}
                  >
                    <span
                      className={`w-7 h-7 rounded-lg flex items-center justify-center font-bold text-xs shrink-0 ${
                        isSelected
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-100 text-slate-600 border border-slate-200'
                      }`}
                    >
                      {badgeLabel}
                    </span>
                    <span className="flex-1 leading-normal">{opt}</span>
                    {isSelected && <CheckCircle2 className="w-5 h-5 text-blue-600 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Bottom Navigation & Question Grid */}
        <div className="p-4 sm:p-5 border-t border-slate-200 bg-slate-50/90 rounded-b-2xl space-y-3">
          {/* Navigation Controls */}
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setCurrentIndex((prev) => Math.max(0, prev - 1))}
              disabled={currentIndex === 0 || isSubmitting}
              className="px-4 py-2 text-xs sm:text-sm font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 disabled:opacity-40 rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>Previous</span>
            </button>

            <div className="text-xs text-slate-500 hidden sm:block font-medium">
              Answered: <span className="font-bold text-blue-700">{answeredCount}</span> / {normalizedQuestions.length}
            </div>

            <button
              type="button"
              onClick={() => setCurrentIndex((prev) => Math.min(normalizedQuestions.length - 1, prev + 1))}
              disabled={currentIndex === normalizedQuestions.length - 1 || isSubmitting}
              className="px-4 py-2 text-xs sm:text-sm font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 disabled:opacity-40 rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <span>Next</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          {/* Question Grid */}
          <div className="pt-2 border-t border-slate-200/80">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Question Navigator
              </span>
              <div className="flex items-center gap-3 text-[11px] text-slate-500">
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-sm bg-blue-600" /> Answered
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-sm border border-slate-300 bg-white" /> Unanswered
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-sm bg-amber-400" /> Flagged
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {normalizedQuestions.map((_, idx) => {
                const isCurrent = idx === currentIndex;
                const isAnswered = answers[idx] !== undefined;
                const isFlagged = flagged[idx];

                let btnStyles = 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100';

                if (isAnswered) {
                  btnStyles = 'bg-blue-600 text-white border-blue-600 font-bold';
                }

                if (isCurrent) {
                  btnStyles += ' ring-2 ring-offset-1 ring-blue-500';
                }

                return (
                  <button
                    key={idx}
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setCurrentIndex(idx)}
                    className={`w-8 h-8 rounded-lg text-xs font-semibold border flex items-center justify-center relative transition-all cursor-pointer ${btnStyles}`}
                  >
                    <span>{idx + 1}</span>
                    {isFlagged && (
                      <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-400 border border-white" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Submit Confirmation Modal */}
      {showConfirmModal && (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 animate-in zoom-in-95 duration-150">
            <div className="w-12 h-12 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center mb-4">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h4 className="text-lg font-bold text-slate-900 mb-1">Submit Practice Exam?</h4>
            <p className="text-xs text-slate-600 mb-4 leading-relaxed">
              You have answered <strong>{answeredCount}</strong> out of{' '}
              <strong>{normalizedQuestions.length}</strong> questions.
              {unansweredCount > 0 && (
                <span className="text-amber-700 block mt-1 font-semibold">
                  ⚠️ You have {unansweredCount} unanswered question{unansweredCount > 1 ? 's' : ''}!
                </span>
              )}
            </p>
            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setShowConfirmModal(false)}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                Return to Exam
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={executeSubmit}
                className="px-5 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg shadow-sm shadow-blue-600/20 inline-flex items-center gap-1.5 cursor-pointer"
              >
                {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isSubmitting ? 'Submitting...' : 'Confirm & Submit'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
