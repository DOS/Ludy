// SPDX-License-Identifier: AGPL-3.0-only
// Member-scoped @Vy Knowledge Base Q&A dialog for Notes (Wave 17A Slice 3, #8345, ADR-0037, ADR-0049):
// asks a question across the caller's own private notes + shared org notes, marks AI vs deterministic
// keyword-snippet mode clearly, and renders clickable source citation chips that jump straight to each note.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_KNOWLEDGE_QA_QUESTION_MAX,
  NOTE_KNOWLEDGE_QA_QUESTION_MIN,
  type NoteKnowledgeCitation,
  type NoteKnowledgeQaResult,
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { ErrorText } from '../ui.tsx';

export interface NoteKnowledgeQaPanelProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectCitation: (citation: NoteKnowledgeCitation) => void;
  /** Optional initial result for deterministic SSR/unit tests. */
  initialResult?: NoteKnowledgeQaResult | null | undefined;
  /** Optional initial question for deterministic SSR/unit tests. */
  initialQuestion?: string | undefined;
}

const EXAMPLE_KEYS = ['onboarding', 'policy', 'meeting'] as const;

export function canSubmitKnowledgeQa(question: string, pending: boolean): boolean {
  const len = question.trim().length;
  return !pending && len >= NOTE_KNOWLEDGE_QA_QUESTION_MIN && len <= NOTE_KNOWLEDGE_QA_QUESTION_MAX;
}

export function NoteKnowledgeQaPanel({
  slug,
  open,
  onOpenChange,
  onSelectCitation,
  initialResult = null,
  initialQuestion = '',
}: NoteKnowledgeQaPanelProps) {
  const t = useTranslations('notes.knowledgeQa');
  const tNotes = useTranslations('notes');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [question, setQuestion] = useState(initialQuestion);
  const [resultEntry, setResultEntry] = useState<{ slug: string; data: NoteKnowledgeQaResult } | null>(() =>
    initialResult ? { slug, data: initialResult } : null,
  );
  const [errorEntry, setErrorEntry] = useState<{ slug: string; error: unknown } | null>(null);
  const prevOpenRef = useRef(open);
  const prevSlugRef = useRef(slug);
  const currentSlugRef = useRef(slug);
  currentSlugRef.current = slug;
  const activeRequestSeqRef = useRef(0);

  const askMutation = useMutation({
    mutationFn: async ({
      question: q,
      requestSlug,
    }: {
      question: string;
      requestSlug: string;
      requestSeq: number;
    }) =>
      clientForOrg(requestSlug).notes.knowledgeQa({
        question: q,
        language: locale.startsWith('en') ? 'en' : 'vi',
      }),
    onSuccess: (data, variables) => {
      if (
        variables.requestSlug !== currentSlugRef.current ||
        variables.requestSeq !== activeRequestSeqRef.current
      ) {
        return;
      }
      setErrorEntry(null);
      setResultEntry({ slug: variables.requestSlug, data });
    },
    onError: (err, variables) => {
      if (
        variables.requestSlug !== currentSlugRef.current ||
        variables.requestSeq !== activeRequestSeqRef.current
      ) {
        return;
      }
      setResultEntry(null);
      setErrorEntry({ slug: variables.requestSlug, error: err });
    },
  });
  const resetMutation = askMutation.reset;
  const isPending = askMutation.isPending && askMutation.variables?.requestSlug === slug;
  const result = resultEntry && resultEntry.slug === slug ? resultEntry.data : null;
  const error = errorEntry && errorEntry.slug === slug ? errorEntry.error : null;

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      activeRequestSeqRef.current += 1;
      setQuestion('');
      setResultEntry(null);
      setErrorEntry(null);
      resetMutation();
    }
  }, [slug, resetMutation]);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open && wasOpen) {
      activeRequestSeqRef.current += 1;
      setResultEntry(null);
      setErrorEntry(null);
      resetMutation();
    } else if (open && !wasOpen) {
      activeRequestSeqRef.current += 1;
      setResultEntry(null);
      setErrorEntry(null);
      resetMutation();
    }
  }, [open, resetMutation]);

  const submitQuestion = (raw: string) => {
    const trimmed = raw.trim();
    if (!canSubmitKnowledgeQa(trimmed, isPending)) return;
    activeRequestSeqRef.current += 1;
    const requestSeq = activeRequestSeqRef.current;
    setQuestion(trimmed);
    setErrorEntry(null);
    askMutation.mutate({ question: trimmed, requestSlug: slug, requestSeq });
  };

  const modeHintKey =
    result?.ai === 'budget'
      ? 'modeHintBudget'
      : result?.ai === 'unavailable'
        ? 'modeHintUnavailable'
        : result?.ai === 'off'
          ? 'modeHintOff'
          : null;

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
                className="whitespace-pre-line text-sm leading-relaxed text-foreground"
                data-testid="note-knowledge-qa-answer-text"
              >
                {result.answer}
              </p>

              {result.citations.length > 0 && (
                <div className="space-y-2 border-t border-border pt-3">
                  <p className="text-xs font-medium text-subtle-foreground">{t('citationsHeading')}</p>
                  <ul
                    className="space-y-2"
                    aria-label={t('citationsHeading')}
                    data-testid="note-knowledge-qa-citations"
                  >
                    {result.citations.map((citation) => (
                      <li key={citation.noteId}>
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
                            <ProjectIcon name="file" className="size-3.5 text-muted-foreground" />
                            <span className="min-w-0 truncate text-sm font-medium text-foreground">
                              {citation.title || t('untitledNote')}
                            </span>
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
                    ))}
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
