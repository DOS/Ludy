// SPDX-License-Identifier: AGPL-3.0-only
// Structured display of submitted Intake Form customAnswers inside Project Triage Inbox (#8703, Wave 19A Slice 3).
// Renders a semantic <dl> list; linkifies URL answers ONLY when verified safe http(s):// (never javascript:/data:).
import { useTranslations } from 'use-intl';
import { normalizeSafeHttpUrl, type ProjectIntakeCustomAnswer } from '@ludy/kernel-contract';
import { useFormat } from '../../i18n/provider.tsx';
import { isSafeHttpUrlAnswer, isValidIsoCalendarDate } from '../../lib/project-portal.ts';

export function ProjectTriageCustomAnswersList({
  answers,
}: {
  answers: readonly ProjectIntakeCustomAnswer[] | null | undefined;
}) {
  const t = useTranslations('projects.triage');
  const f = useFormat();

  if (!answers || answers.length === 0) return null;

  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="triage-custom-answers"
    >
      <p className="text-xs font-semibold text-muted-foreground">{t('customAnswersHeading')}</p>
      <dl className="divide-y divide-border">
        {answers.map((answer) => {
          const safeHref =
            answer.type === 'url' && isSafeHttpUrlAnswer(answer.value)
              ? normalizeSafeHttpUrl(answer.value)
              : null;
          const displayValue =
            answer.type === 'date' && isValidIsoCalendarDate(answer.value)
              ? f.date(answer.value)
              : answer.value;

          return (
            <div
              key={answer.key}
              className="grid gap-1 py-2 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,180px)_1fr] sm:gap-3"
              data-testid={`triage-custom-answer-${answer.key}`}
            >
              <dt className="break-words text-xs font-medium text-muted-foreground">{answer.label}</dt>
              <dd className="min-w-0 break-words whitespace-pre-wrap text-sm text-foreground">
                {safeHref ? (
                  <a
                    href={safeHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 items-center break-all text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-0"
                    data-testid={`triage-custom-answer-link-${answer.key}`}
                  >
                    {answer.value}
                  </a>
                ) : (
                  <span>{displayValue}</span>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
