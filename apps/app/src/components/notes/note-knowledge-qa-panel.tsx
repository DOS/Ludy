// SPDX-License-Identifier: AGPL-3.0-only
// Member-scoped @Vy Knowledge Base Q&A dialog for Notes (Wave 17A Slice 3, #8345; Wave 26 Slice 3, #9589; ADR-0037, ADR-0049):
// asks a question across caller-readable private notes, shared org notes, active SOPs, or a selected notebook,
// marks AI vs deterministic keyword-snippet mode clearly, renders inline clickable [1] citations and SOP trust badges,
// and offers explicit human-confirmed 1-click Copy with sources and Save as private note actions.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_BODY_MAX,
  NOTE_KNOWLEDGE_QA_QUESTION_MAX,
  NOTE_KNOWLEDGE_QA_QUESTION_MIN,
  NOTE_KNOWLEDGE_QA_SCOPES,
  NOTE_TITLE_MAX,
  type NoteKnowledgeCitation,
  type NoteKnowledgeQaResult,
  type NoteKnowledgeQaScope,
  type NoteWritten,
  type NotebookSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { ErrorText } from '../ui.tsx';
import { NoteSopBadge } from './note-sop-controls.tsx';

export interface NoteKnowledgeQaPanelProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectCitation: (citation: NoteKnowledgeCitation) => void;
  /** Optional readable notebooks for notebook-scoped retrieval. */
  notebooks?: readonly Pick<NotebookSummary, 'id' | 'name' | 'visibility'>[] | undefined;
  /** Whether the caller can save an answer as a private note (writers only; false for viewers). */
  canSaveAsNote?: boolean | undefined;
  /** Called after explicit human click saves the answer as a private note (e.g. to refresh lists). */
  onSavedNoteCreated?: ((written: NoteWritten) => void) | undefined;
  /** Called when the user clicks "Open note" after saving the answer as a private note. */
  onOpenSavedNote?: ((noteId: string) => void) | undefined;
  /** Optional initial result for deterministic SSR/unit tests. */
  initialResult?: NoteKnowledgeQaResult | null | undefined;
  /** Optional initial question for Home Vy prefill or deterministic SSR/unit tests. */
  initialQuestion?: string | undefined;
  /** Optional initial retrieval scope for deterministic SSR/unit tests. */
  initialScope?: NoteKnowledgeQaScope | undefined;
}

export type AnswerCitationSegment =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'citation'; readonly index: number; readonly label: string };

const EXAMPLE_KEYS = ['onboarding', 'policy', 'meeting'] as const;

export function canSubmitKnowledgeQa(question: string, pending: boolean): boolean {
  const len = question.trim().length;
  return !pending && len >= NOTE_KNOWLEDGE_QA_QUESTION_MIN && len <= NOTE_KNOWLEDGE_QA_QUESTION_MAX;
}

/** Parses inline `[1]`, `[2]` citation references inside an answer, converting only valid 1..citationCount indices. */
export function parseAnswerCitationSegments(answer: string, citationCount: number): AnswerCitationSegment[] {
  if (answer.length === 0) return [];
  if (citationCount <= 0 || !answer.includes('[')) {
    return [{ type: 'text', value: answer }];
  }
  const segments: AnswerCitationSegment[] = [];
  const regex = /\[(\d+)\]/g;
  let lastIndex = 0;
  for (const match of answer.matchAll(regex)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const num = Number(match[1]);
    if (Number.isInteger(num) && num >= 1 && num <= citationCount) {
      if (start > lastIndex) {
        segments.push({ type: 'text', value: answer.slice(lastIndex, start) });
      }
      segments.push({ type: 'citation', index: num - 1, label: `[${num}]` });
      lastIndex = start + raw.length;
    }
  }
  if (lastIndex < answer.length) {
    segments.push({ type: 'text', value: answer.slice(lastIndex) });
  }
  return segments;
}

function citationTrustTag(citation: NoteKnowledgeCitation, language: 'vi' | 'en'): string | null {
  if (citation.docKind !== 'sop') return null;
  if (citation.archivedAt || citation.sopStatus === 'archived') {
    return language === 'en' ? 'SOP: Archived' : 'SOP: Lưu trữ';
  }
  if (citation.reviewOverdue) {
    return language === 'en' ? 'SOP: Review overdue' : 'SOP: Quá hạn rà soát';
  }
  if (citation.sopStatus === 'active') {
    if (citation.verifiedAt) {
      return language === 'en' ? 'SOP: Active, verified' : 'SOP: Đang áp dụng, đã xác nhận';
    }
    return language === 'en' ? 'SOP: Active' : 'SOP: Đang áp dụng';
  }
  return language === 'en' ? 'SOP: Draft' : 'SOP: Bản nháp';
}

function sanitizeWikiTitle(raw: string): string {
  return raw.replace(/[[\]|]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Formats the Q&A answer and numbered citations for 1-click clipboard copy. */
export function formatKnowledgeQaCopyText(
  question: string,
  result: NoteKnowledgeQaResult,
  language: 'vi' | 'en' = 'vi',
): string {
  const trimmedQ = question.trim();
  const questionLabel = language === 'en' ? 'Question' : 'Câu hỏi';
  const sourcesHeading = language === 'en' ? 'Sources' : 'Nguồn tham khảo';
  const untitled = language === 'en' ? 'Untitled note' : 'Ghi chú chưa đặt tên';
  const lines: string[] = [];
  if (trimmedQ) {
    lines.push(`${questionLabel}: ${trimmedQ}`);
    lines.push('');
  }
  lines.push(result.answer.trim());
  if (result.citations.length > 0) {
    lines.push('');
    lines.push(`${sourcesHeading}:`);
    result.citations.forEach((citation, idx) => {
      const title = citation.title.trim() || untitled;
      const trust = citationTrustTag(citation, language);
      const nb = citation.notebookName ? `, ${citation.notebookName}` : '';
      const meta = trust ? ` (${trust}${nb})` : citation.notebookName ? ` (${citation.notebookName})` : '';
      lines.push(`[${idx + 1}] ${title}${meta}`);
    });
  }
  return lines.join('\n').trim();
}

/** Builds an explicit human-confirmed `notes.create` payload preserving `[[wikilinks]]` and `tainted` metadata. */
export function buildKnowledgeQaSavedNotePayload(
  question: string,
  result: NoteKnowledgeQaResult,
  language: 'vi' | 'en' = 'vi',
): {
  title: string;
  body: string;
  visibility: 'private';
  tags: string[];
  tainted: boolean;
} {
  const prefix = language === 'en' ? 'Ask Vy' : 'Hỏi Vy';
  const fallbackTitle = language === 'en' ? 'Vy Notes Q&A' : 'Tra cứu từ Vy';
  const trimmedQ = question.replace(/\s+/g, ' ').trim();
  const rawTitle = trimmedQ ? `${prefix}: ${trimmedQ}` : fallbackTitle;
  const title = rawTitle.slice(0, NOTE_TITLE_MAX).trim() || fallbackTitle;

  const questionHeading = language === 'en' ? '## Question' : '## Câu hỏi';
  const answerHeading = language === 'en' ? '## Answer from Vy' : '## Câu trả lời từ Vy';
  const sourcesHeading = language === 'en' ? '## Sources' : '## Nguồn tham khảo';
  const untitled = language === 'en' ? 'Untitled note' : 'Ghi chú chưa đặt tên';

  const sections: string[] = [];
  if (trimmedQ) {
    sections.push(`${questionHeading}\n${trimmedQ}`);
  }
  sections.push(`${answerHeading}\n${result.answer.trim()}`);
  if (result.citations.length > 0) {
    const sourceLines = result.citations.map((citation, idx) => {
      const safeTitle = sanitizeWikiTitle(citation.title) || untitled;
      const wikilink = `[[${citation.noteId}|${safeTitle}]]`;
      const trust = citationTrustTag(citation, language);
      return trust ? `- [${idx + 1}] ${wikilink} (${trust})` : `- [${idx + 1}] ${wikilink}`;
    });
    sections.push(`${sourcesHeading}\n${sourceLines.join('\n')}`);
  }

  return {
    title,
    body: sections.join('\n\n').slice(0, NOTE_BODY_MAX),
    visibility: 'private',
    tags: ['vy-qa'],
    tainted: result.tainted || result.citations.some((c) => c.tainted === true),
  };
}

export function NoteKnowledgeQaPanel(props: NoteKnowledgeQaPanelProps) {
  const [prevOpen, setPrevOpen] = useState(props.open);
  const [hasClosed, setHasClosed] = useState(false);

  if (prevOpen !== props.open) {
    if (prevOpen && !props.open) {
      setHasClosed(true);
    }
    setPrevOpen(props.open);
  }

  // #9293: Lazy-mount dialog body, mutations, and filter state strictly when open.
  if (!props.open) return null;

  return (
    <NoteKnowledgeQaPanelBody
      {...props}
      initialResult={hasClosed ? null : props.initialResult}
    />
  );
}

function NoteKnowledgeQaPanelBody({
  slug,
  open,
  onOpenChange,
  onSelectCitation,
  notebooks = [],
  canSaveAsNote = true,
  onSavedNoteCreated,
  onOpenSavedNote,
  initialResult = null,
  initialQuestion = '',
  initialScope = 'all',
}: NoteKnowledgeQaPanelProps) {
  const t = useTranslations('notes.knowledgeQa');
  const tNotes = useTranslations('notes');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const inputId = useId();
  const notebookSelectId = useId();
  const citationsListId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const [question, setQuestion] = useState(initialQuestion);
  const [scope, setScope] = useState<NoteKnowledgeQaScope>(initialScope);
  const [notebookId, setNotebookId] = useState('');
  const [resultEntry, setResultEntry] = useState<{ slug: string; question: string; data: NoteKnowledgeQaResult } | null>(
    () => (initialResult ? { slug, question: initialQuestion, data: initialResult } : null),
  );
  const [errorEntry, setErrorEntry] = useState<{ slug: string; error: unknown } | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [savedNoteEntry, setSavedNoteEntry] = useState<{ slug: string; noteId: string } | null>(null);
  const [saveErrorEntry, setSaveErrorEntry] = useState<{ slug: string; error: unknown } | null>(null);

  const prevSlugRef = useRef(slug);
  const prevInitialQuestionRef = useRef(initialQuestion);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const activeRequestSeqRef = useRef(0);
  const activeSaveSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        globalThis.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const filteredNotebooks = useMemo(() => {
    // Org notes live only in org notebooks; private notes may live in either private or shared org notebooks.
    if (scope === 'org') return notebooks.filter((nb) => nb.visibility === 'org');
    return notebooks;
  }, [notebooks, scope]);

  const effectiveNotebookId = useMemo(
    () => (notebookId && filteredNotebooks.some((nb) => nb.id === notebookId) ? notebookId : ''),
    [notebookId, filteredNotebooks],
  );

  const askMutation = useMutation({
    mutationFn: async ({
      question: q,
      selectedScope,
      selectedNotebookId,
      originOrg,
    }: {
      question: string;
      selectedScope: NoteKnowledgeQaScope;
      selectedNotebookId: string;
      originOrg: string;
      originEpoch: number;
      requestSeq: number;
    }) =>
      clientForOrg(originOrg).notes.knowledgeQa({
        question: q,
        language,
        scope: selectedScope,
        ...(selectedNotebookId ? { notebookId: selectedNotebookId } : {}),
      }),
    onSuccess: (data, variables) => {
      if (
        !mountedRef.current ||
        !isSameOrgContext(variables.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== variables.originEpoch ||
        variables.requestSeq !== activeRequestSeqRef.current
      ) {
        return;
      }
      setErrorEntry(null);
      setCopyStatus('idle');
      setSavedNoteEntry(null);
      setSaveErrorEntry(null);
      setResultEntry({ slug: variables.originOrg, question: variables.question, data });
    },
    onError: (err, variables) => {
      if (
        !mountedRef.current ||
        !isSameOrgContext(variables.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== variables.originEpoch ||
        variables.requestSeq !== activeRequestSeqRef.current
      ) {
        return;
      }
      setResultEntry(null);
      setSavedNoteEntry(null);
      setSaveErrorEntry(null);
      setErrorEntry({ slug: variables.originOrg, error: err });
    },
  });

  const saveNoteMutation = useMutation({
    mutationFn: async ({
      payload,
      originOrg,
    }: {
      payload: ReturnType<typeof buildKnowledgeQaSavedNotePayload>;
      originOrg: string;
      originEpoch: number;
      saveSeq: number;
    }) => clientForOrg(originOrg).notes.create(payload),
    onSuccess: (written, variables) => {
      const sameOrgAndEpoch =
        isSameOrgContext(variables.originOrg, activeSlugRef) &&
        getCacheEpoch(queryClient) === variables.originEpoch;
      if (!sameOrgAndEpoch) return;
      // Always refresh the notes list on save success even if the dialog closed or a new question started.
      onSavedNoteCreated?.(written);
      if (!mountedRef.current || variables.saveSeq !== activeSaveSeqRef.current) {
        return;
      }
      setSaveErrorEntry(null);
      setSavedNoteEntry({ slug: variables.originOrg, noteId: written.noteId });
    },
    onError: (err, variables) => {
      if (
        !mountedRef.current ||
        !isSameOrgContext(variables.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== variables.originEpoch ||
        variables.saveSeq !== activeSaveSeqRef.current
      ) {
        return;
      }
      setSaveErrorEntry({ slug: variables.originOrg, error: err });
    },
  });

  const resetAskMutation = askMutation.reset;
  const resetSaveMutation = saveNoteMutation.reset;
  const isPending = askMutation.isPending && askMutation.variables?.originOrg === slug;
  const isSavingNote = saveNoteMutation.isPending && saveNoteMutation.variables?.originOrg === slug;
  const result = resultEntry && resultEntry.slug === slug ? resultEntry.data : null;
  const resultQuestion = resultEntry && resultEntry.slug === slug ? resultEntry.question : question;
  const error = errorEntry && errorEntry.slug === slug ? errorEntry.error : null;
  const savedNoteId = savedNoteEntry && savedNoteEntry.slug === slug ? savedNoteEntry.noteId : null;
  const saveError = saveErrorEntry && saveErrorEntry.slug === slug ? saveErrorEntry.error : null;

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      activeRequestSeqRef.current += 1;
      activeSaveSeqRef.current += 1;
      setQuestion('');
      setScope('all');
      setNotebookId('');
      setResultEntry(null);
      setErrorEntry(null);
      setCopyStatus('idle');
      setSavedNoteEntry(null);
      setSaveErrorEntry(null);
      resetAskMutation();
      resetSaveMutation();
    }
  }, [slug, resetAskMutation, resetSaveMutation]);

  useEffect(() => {
    if (initialQuestion !== prevInitialQuestionRef.current) {
      prevInitialQuestionRef.current = initialQuestion;
      if (initialQuestion.trim() !== '') {
        setQuestion(initialQuestion);
      }
    }
  }, [initialQuestion]);

  const submitQuestion = (raw: string, overrideScope?: NoteKnowledgeQaScope) => {
    const trimmed = raw.trim();
    if (!canSubmitKnowledgeQa(trimmed, isPending)) return;
    const selectedScope = overrideScope ?? scope;
    const selectedNotebookId =
      overrideScope && overrideScope !== scope ? '' : effectiveNotebookId;
    activeRequestSeqRef.current += 1;
    activeSaveSeqRef.current += 1;
    const requestSeq = activeRequestSeqRef.current;
    const originEpoch = getCacheEpoch(queryClient);
    setQuestion(trimmed);
    setErrorEntry(null);
    setCopyStatus('idle');
    setSavedNoteEntry(null);
    setSaveErrorEntry(null);
    askMutation.mutate({
      question: trimmed,
      selectedScope,
      selectedNotebookId,
      originOrg: slug,
      originEpoch,
      requestSeq,
    });
  };

  const handleCopyWithSources = async () => {
    if (!result) return;
    const text = formatKnowledgeQaCopyText(resultQuestion, result, language);
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current || !isSameOrgContext(slug, activeSlugRef)) return;
      setCopyStatus('copied');
      if (copyTimerRef.current !== null) globalThis.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = globalThis.setTimeout(() => {
        if (mountedRef.current) setCopyStatus('idle');
      }, 2_500);
    } catch {
      if (mountedRef.current && isSameOrgContext(slug, activeSlugRef)) {
        setCopyStatus('failed');
      }
    }
  };

  const handleSaveAsPrivateNote = () => {
    if (!result || !canSaveAsNote || isSavingNote || savedNoteId !== null) return;
    const payload = buildKnowledgeQaSavedNotePayload(resultQuestion, result, language);
    activeSaveSeqRef.current += 1;
    const saveSeq = activeSaveSeqRef.current;
    const originEpoch = getCacheEpoch(queryClient);
    setSaveErrorEntry(null);
    saveNoteMutation.mutate({
      payload,
      originOrg: slug,
      originEpoch,
      saveSeq,
    });
  };

  const modeHintKey =
    result?.ai === 'budget'
      ? 'modeHintBudget'
      : result?.ai === 'unavailable'
        ? 'modeHintUnavailable'
        : result?.ai === 'off'
          ? 'modeHintOff'
          : null;

  const answerSegments = useMemo(
    () => (result ? parseAnswerCitationSegments(result.answer, result.citations.length) : []),
    [result],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tCommon('close')}
        initialFocus={inputRef}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        data-testid="note-knowledge-qa-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ProjectIcon name="sparkles" className="size-4 text-primary" />
            <span>{t('title')}</span>
          </DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(event) => {
              event.preventDefault();
              submitQuestion(question);
            }}
          >
            <label htmlFor={inputId} className="sr-only">
              {t('inputLabel')}
            </label>
            <Input
              ref={inputRef}
              id={inputId}
              type="text"
              value={question}
              maxLength={NOTE_KNOWLEDGE_QA_QUESTION_MAX}
              placeholder={t('placeholder')}
              onChange={(event) => setQuestion(event.target.value)}
              disabled={isPending}
              data-testid="note-knowledge-qa-input"
              className="min-h-11 min-w-0 flex-1"
            />
            <Button
              type="submit"
              loading={isPending}
              disabled={!canSubmitKnowledgeQa(question, isPending)}
              data-testid="note-knowledge-qa-submit"
              className="min-h-11 shrink-0"
            >
              <ProjectIcon name="sparkles" className="size-3.5" />
              <span>{t('askAction')}</span>
            </Button>
          </form>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div
              role="group"
              aria-label={t('scopeLabel')}
              data-testid="note-knowledge-qa-scopes"
              className="flex flex-wrap gap-1.5"
            >
              {NOTE_KNOWLEDGE_QA_SCOPES.map((option) => {
                const active = scope === option;
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={active}
                    disabled={isPending}
                    onClick={() => {
                      if (scope === option) return;
                      activeRequestSeqRef.current += 1;
                      activeSaveSeqRef.current += 1;
                      setScope(option);
                      setResultEntry(null);
                      setErrorEntry(null);
                      setCopyStatus('idle');
                      setSavedNoteEntry(null);
                      setSaveErrorEntry(null);
                      resetAskMutation();
                      if (notebookId && option === 'org') {
                        const stillVisible = notebooks.some((nb) => nb.id === notebookId && nb.visibility === 'org');
                        if (!stillVisible) setNotebookId('');
                      }
                    }}
                    data-testid={`note-knowledge-qa-scope-${option}`}
                    className={cn(
                      'inline-flex min-h-11 items-center rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-8',
                      active
                        ? 'border-primary/40 bg-primary/15 text-link'
                        : 'border-border bg-muted/30 text-foreground hover:bg-muted',
                    )}
                  >
                    {t(`scopes.${option}`)}
                  </button>
                );
              })}
            </div>

            {filteredNotebooks.length > 0 && (
              <div className="flex shrink-0 items-center gap-1.5">
                <label htmlFor={notebookSelectId} className="sr-only">
                  {t('notebookFilterLabel')}
                </label>
                <NativeSelect
                  id={notebookSelectId}
                  size="sm"
                  value={effectiveNotebookId}
                  disabled={isPending}
                  aria-label={t('notebookFilterLabel')}
                  onChange={(event) => {
                    activeRequestSeqRef.current += 1;
                    activeSaveSeqRef.current += 1;
                    setNotebookId(event.target.value);
                    setResultEntry(null);
                    setErrorEntry(null);
                    setCopyStatus('idle');
                    setSavedNoteEntry(null);
                    setSaveErrorEntry(null);
                    resetAskMutation();
                  }}
                  data-testid="note-knowledge-qa-notebook-select"
                  className="w-full text-xs text-foreground max-md:min-h-11 sm:w-44"
                >
                  <NativeSelectOption value="">{t('notebookFilterAll')}</NativeSelectOption>
                  {filteredNotebooks.map((nb) => (
                    <NativeSelectOption key={nb.id} value={nb.id}>
                      {nb.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <p className="text-xs font-medium text-subtle-foreground">{t('examplesLabel')}</p>
            <div className="flex flex-wrap gap-1.5" data-testid="note-knowledge-qa-examples">
              {EXAMPLE_KEYS.map((key) => {
                const prompt = t(`examples.${key}`);
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={isPending}
                    onClick={() => submitQuestion(prompt)}
                    data-testid={`note-knowledge-qa-example-${key}`}
                    className="inline-flex min-h-11 items-center rounded-full border border-border bg-muted/40 px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-8"
                  >
                    {prompt}
                  </button>
                );
              })}
            </div>
          </div>

          {error !== null && (
            <div data-testid="note-knowledge-qa-error">
              <ErrorText>{errorMessage(error)}</ErrorText>
            </div>
          )}

          {isPending && (
            <div
              role="status"
              aria-busy="true"
              aria-label={t('searching')}
              data-testid="note-knowledge-qa-loading"
              className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-4"
            >
              <p className="text-xs text-subtle-foreground">{t('searching')}</p>
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          )}

          {!isPending && result && (
            <section
              aria-label={t('answerRegionLabel')}
              data-testid="note-knowledge-qa-answer"
              className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={result.ai === 'used' ? 'proposal' : 'secondary'}
                    data-testid="note-knowledge-qa-mode-badge"
                  >
                    {result.ai === 'used'
                      ? t('modeAi')
                      : result.ai === 'no_matches'
                        ? t('modeNoMatches')
                        : t('modeKeyword')}
                  </Badge>
                  {result.matchedCount > 0 && (
                    <span className="text-xs text-subtle-foreground" data-testid="note-knowledge-qa-matched-count">
                      {t('matchedCount', { count: String(result.matchedCount) })}
                    </span>
                  )}
                </div>
              </div>

              {modeHintKey && (
                <p className="text-xs text-subtle-foreground" data-testid="note-knowledge-qa-mode-hint">
                  {t(modeHintKey)}
                </p>
              )}

              <p
                className="whitespace-pre-line break-words text-sm leading-relaxed text-foreground"
                data-testid="note-knowledge-qa-answer-text"
              >
                {answerSegments.map((segment, segIdx) => {
                  if (segment.type === 'text') {
                    return <span key={`text-${segIdx}`}>{segment.value}</span>;
                  }
                  const cited = result.citations[segment.index];
                  if (!cited) {
                    return <span key={`fallback-${segIdx}`}>{segment.label}</span>;
                  }
                  const citeNum = segment.index + 1;
                  return (
                    <button
                      key={`cite-${segIdx}-${cited.noteId}`}
                      type="button"
                      aria-label={t('inlineCitationLabel', {
                        index: String(citeNum),
                        title: cited.title || t('untitledNote'),
                      })}
                      onClick={() => {
                        onOpenChange(false);
                        onSelectCitation(cited);
                      }}
                      data-testid={`note-knowledge-qa-inline-cite-${citeNum}`}
                      className="mx-0.5 inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-primary/30 bg-primary/15 px-1.5 py-0.5 align-baseline text-xs font-semibold text-link transition-colors hover:bg-primary/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6 md:min-w-6"
                    >
                      {segment.label}
                    </button>
                  );
                })}
              </p>

              {result.ai !== 'no_matches' && (
                <div className="flex flex-wrap items-center gap-2 pt-1" data-testid="note-knowledge-qa-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      void handleCopyWithSources();
                    }}
                    data-testid="note-knowledge-qa-copy-btn"
                    className="min-h-11 md:min-h-8"
                  >
                    <ProjectIcon name={copyStatus === 'copied' ? 'check' : 'template'} className="size-3.5" />
                    <span>{copyStatus === 'copied' ? t('copied') : t('copyWithSources')}</span>
                  </Button>

                  {canSaveAsNote && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={isSavingNote}
                      disabled={isSavingNote || savedNoteId !== null}
                      onClick={handleSaveAsPrivateNote}
                      data-testid="note-knowledge-qa-save-note-btn"
                      className="min-h-11 md:min-h-8"
                    >
                      <ProjectIcon name={savedNoteId ? 'check' : 'file'} className="size-3.5" />
                      <span>
                        {isSavingNote
                          ? t('savingNote')
                          : savedNoteId
                            ? t('savedAsNote')
                            : t('saveAsNote')}
                      </span>
                    </Button>
                  )}

                  {savedNoteId && (
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      onClick={() => {
                        onOpenChange(false);
                        if (onOpenSavedNote) {
                          onOpenSavedNote(savedNoteId);
                        } else {
                          onSelectCitation({
                            noteId: savedNoteId,
                            title: buildKnowledgeQaSavedNotePayload(resultQuestion, result, language).title,
                            visibility: 'private',
                            editableByOrg: false,
                            revision: 1,
                            updatedAt: new Date().toISOString(),
                            excerpt: '',
                          });
                        }
                      }}
                      data-testid="note-knowledge-qa-open-saved-note"
                      className="min-h-11 md:min-h-8"
                    >
                      <span>{t('openSavedNote')}</span>
                    </Button>
                  )}
                </div>
              )}

              <div aria-live="polite" className="space-y-1">
                {copyStatus === 'failed' && (
                  <p className="text-xs text-destructive" data-testid="note-knowledge-qa-copy-error">
                    {t('copyFailed')}
                  </p>
                )}
                {saveError !== null && (
                  <div data-testid="note-knowledge-qa-save-error">
                    <ErrorText>{errorMessage(saveError)}</ErrorText>
                  </div>
                )}
              </div>

              {result.citations.length > 0 && (
                <div className="space-y-2 border-t border-border pt-3">
                  <p className="text-xs font-medium text-subtle-foreground">{t('citationsHeading')}</p>
                  <ul
                    id={citationsListId}
                    className="space-y-2"
                    aria-label={t('citationsHeading')}
                    data-testid="note-knowledge-qa-citations"
                  >
                    {result.citations.map((citation, index) => {
                      const isArchivedCitation = Boolean(citation.archivedAt) || citation.sopStatus === 'archived';
                      const isActiveVerifiedSop =
                        !isArchivedCitation &&
                        citation.docKind === 'sop' &&
                        citation.sopStatus === 'active' &&
                        Boolean(citation.verifiedAt) &&
                        !citation.reviewOverdue;
                      return (
                        <li key={citation.noteId} id={`${citationsListId}-source-${index + 1}`}>
                          <button
                            type="button"
                            onClick={() => {
                              onOpenChange(false);
                              onSelectCitation(citation);
                            }}
                            data-testid={`note-knowledge-qa-citation-${citation.noteId}`}
                            className="flex min-h-11 w-full flex-col gap-1 rounded-lg border border-border bg-background px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          >
                            <span className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="inline-flex h-5 min-w-6 items-center justify-center rounded border border-primary/30 bg-primary/15 px-1 text-xs font-semibold text-link"
                                data-testid={`note-knowledge-qa-citation-index-${index + 1}`}
                              >
                                {`[${index + 1}]`}
                              </span>
                              <ProjectIcon name="file" className="size-3.5 text-muted-foreground" />
                              <span className="min-w-0 truncate text-sm font-medium text-foreground">
                                {citation.title || t('untitledNote')}
                              </span>
                              <NoteSopBadge
                                note={{
                                  docKind: citation.docKind,
                                  sopStatus: isArchivedCitation && citation.docKind === 'sop' ? 'archived' : citation.sopStatus,
                                  reviewOverdue: isArchivedCitation ? false : citation.reviewOverdue,
                                }}
                              />
                              {isActiveVerifiedSop && (
                                <Badge variant="success" data-testid="note-knowledge-qa-trust-verified">
                                  {t('trustVerified')}
                                </Badge>
                              )}
                              {citation.notebookName && (
                                <Badge variant="outline" data-testid="note-knowledge-qa-notebook-badge">
                                  {citation.notebookName}
                                </Badge>
                              )}
                              <Badge variant={citation.visibility === 'org' ? 'secondary' : 'outline'}>
                                {citation.visibility === 'org' ? tNotes('shared') : tNotes('private')}
                              </Badge>
                              {citation.visibility === 'org' && citation.editableByOrg && (
                                <Badge variant="secondary">{tNotes('wiki.badge')}</Badge>
                              )}
                            </span>
                            {citation.excerpt && (
                              <span className="line-clamp-2 text-xs text-subtle-foreground">
                                {citation.excerpt}
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </section>
          )}

          <p className="text-xs text-subtle-foreground">{t('privacyNotice')}</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
