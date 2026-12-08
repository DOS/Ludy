// SPDX-License-Identifier: AGPL-3.0-only
// "Vy đối chiếu báo giá nháp với biên bản cuộc họp đã công bố trước khi gửi" (#6337, Proposal 3 on #932):
// shown on a draft quote inside QuoteEditor when the meetings module is enabled and the deal has readable published meetings.
// Nothing is saved or changed on the quote; the user reads each grounded discrepancy and edits or sends themselves.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { QUOTE_CHECK_DECISIONS_MAX, QUOTE_CHECK_ITEMS_MAX, type QuoteCheckAnswer, type QuoteCheckDiscrepancy, type QuoteCheckStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { AiActionButton } from './ai-action-button.tsx';
import { ErrorText } from './ui.tsx';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const KNOWN_FAILURES = [
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'QUOTE_CHECK_TIMEOUT',
  'QUOTE_CHECK_FAILED',
  'QUOTE_CHECK_UNPARSABLE',
  'QUOTE_CHECK_UNGROUNDED',
  'QUOTE_CHECK_TOO_LONG',
  'QUOTE_CHECK_NO_MINUTES',
  'QUOTE_CHECK_AUTO_DRAFT_OFF',
  'QUOTE_CHECK_BUSY',
] as const;

/** Maps a fixed server error code from quoteCheck.check to a known i18n message key, or 'default'. */
export function quoteCheckFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

export type QuoteCheckBlockedKey = 'off' | 'forbidden' | 'paused' | 'budget';

/** Resolves why Vy cannot check this draft quote right now, or null when ready. */
export function quoteCheckBlockedKey(status: QuoteCheckStatus, aiStatus: AiAvailabilityStatus): QuoteCheckBlockedKey | null {
  if (!status.available) return null;
  if (status.reason === 'off' || status.reason === 'forbidden' || status.reason === 'paused' || status.reason === 'budget') {
    return status.reason;
  }
  if (aiStatus === 'off') return 'off';
  if (aiStatus === 'budgetStop') return 'budget';
  return null;
}

export function QuoteMinutesCheck({ quoteId, quoteVersion, dirty }: { quoteId: string; quoteVersion?: number; dirty: boolean }) {
  const t = useTranslations('quotes.minutesCheck');
  const f = useFormat();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const slug = params?.slug ?? '';
  const blockedId = useId();
  const input = quoteVersion !== undefined ? { quoteId, quoteVersion } : { quoteId };
  const status = useQuery({ ...orpc.meetings.quoteCheck.status.queryOptions({ input }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const check = useMutation({
    mutationFn: (): Promise<QuoteCheckAnswer> => orpc.meetings.quoteCheck.check.call(input),
    onSuccess: (answer) => {
      if (answer.errorCode === 'QUOTE_CHECK_NO_MINUTES') {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.quoteCheck.status.key({ input }) });
      }
    },
  });

  const data = status.data;
  if (!data || !data.available) return null;

  const blocked = quoteCheckBlockedKey(data, ai.status);
  const blockedReason = blocked !== null ? t(`blocked.${blocked}`) : null;
  const cost = data.estimate?.cost ?? null;
  const tokens = data.estimate ? data.estimate.inputTokens + data.estimate.outputTokens : null;

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="quote-minutes-check">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-sm font-medium text-foreground">{t('title')}</p>
          <p className="text-xs text-muted-foreground">{t('description', { count: f.number(data.meetingCount) })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AiActionButton
            aiModule="meetings"
            blockedReason={blockedReason}
            blockedReasonId={blockedId}
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 sm:min-h-9"
            loading={check.isPending}
            disabled={blockedReason === null && (dirty || check.isPending)}
            onClick={() => check.mutate()}
            data-testid="quote-minutes-check-button"
          >
            {t('action')}
          </AiActionButton>
        </div>
      </div>

      {blockedReason !== null && (
        <p className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="quote-minutes-blocked">
          {blockedReason}
        </p>
      )}
      {blockedReason === null && dirty && (
        <p className="text-xs text-muted-foreground" data-testid="quote-minutes-dirty">
          {t('dirtyHint')}
        </p>
      )}
      {blockedReason === null && !dirty && cost !== null && (
        <p className="text-xs text-muted-foreground" data-testid="quote-minutes-estimate">
          {t('estimate', { cost: f.aiAmount(cost) })}
        </p>
      )}
      {blockedReason === null && !dirty && cost === null && tokens !== null && (
        <p className="text-xs text-muted-foreground" data-testid="quote-minutes-estimate">
          {t('estimateTokens', { tokens: f.number(tokens) })}
        </p>
      )}

      <div role="status" aria-live="polite" className="space-y-2">
        {check.isPending && (
          <p className="text-xs text-muted-foreground" data-testid="quote-minutes-running">
            {t('running')}
          </p>
        )}
        {check.error && <ErrorText>{errorMessage(check.error)}</ErrorText>}
        {!dirty && check.data && (
          <QuoteMinutesCheckResult answer={check.data} meetingCount={data.meetingCount} slug={slug} />
        )}
      </div>
    </div>
  );
}

export function QuoteMinutesCheckResult({
  answer,
  meetingCount,
  slug,
}: {
  answer: QuoteCheckAnswer;
  meetingCount: number;
  slug: string;
}) {
  const t = useTranslations('quotes.minutesCheck');
  const f = useFormat();

  if (answer.state === 'failed') {
    return <ErrorText>{t(`errors.${quoteCheckFailureKey(answer.errorCode)}`)}</ErrorText>;
  }

  if (answer.state === 'none' || answer.discrepancies.length === 0) {
    return (
      <div className="space-y-1 rounded-md border border-border bg-muted p-3" data-testid="quote-minutes-check-none">
        <p className="text-sm text-foreground">{t('none', { count: f.number(meetingCount) })}</p>
        {answer.dropped > 0 && (
          <p className="text-xs text-muted-foreground">{t('dropped', { count: f.number(answer.dropped) })}</p>
        )}
        {answer.cut !== undefined && (
          <p className="text-xs text-muted-foreground" data-testid="quote-minutes-check-cut">{t('cut', { count: f.number(answer.cut), decisions: String(QUOTE_CHECK_DECISIONS_MAX), items: String(QUOTE_CHECK_ITEMS_MAX) })}</p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2" data-testid="quote-minutes-check-results">
      <p className="text-xs font-medium text-foreground">{t('found', { count: f.number(answer.discrepancies.length) })}</p>
      <ul className="space-y-2">
        {answer.discrepancies.map((item, idx) => (
          <DiscrepancyCard key={`${item.field}-${item.lineNo ?? 'hdr'}-${idx}`} item={item} slug={slug} />
        ))}
      </ul>
      {answer.dropped > 0 && (
        <p className="text-xs text-muted-foreground">{t('dropped', { count: f.number(answer.dropped) })}</p>
      )}
      {answer.cut !== undefined && (
        <p className="text-xs text-muted-foreground" data-testid="quote-minutes-check-cut">{t('cut', { count: f.number(answer.cut), decisions: String(QUOTE_CHECK_DECISIONS_MAX), items: String(QUOTE_CHECK_ITEMS_MAX) })}</p>
      )}
    </div>
  );
}

function DiscrepancyCard({ item, slug }: { item: QuoteCheckDiscrepancy; slug: string }) {
  const t = useTranslations('quotes.minutesCheck');
  const f = useFormat();
  const fieldLabel =
    item.field === 'line'
      ? t('fields.line', { lineNo: String(item.lineNo ?? '') })
      : t(`fields.${item.field}`);
  const citationLabel =
    item.citation.kind === 'decision'
      ? t('citedDecision', { index: String(item.citation.decisionIndex), date: f.date(item.citation.heldOn) })
      : t('citedItem', { date: f.date(item.citation.heldOn) });

  return (
    <li className="space-y-1.5 rounded-md border border-border bg-muted p-3 text-sm" data-testid="quote-minutes-discrepancy">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{fieldLabel}</Badge>
        <span className="text-xs text-muted-foreground">{item.quoteSnippet}</span>
      </div>
      <p className="text-sm text-foreground">{item.why}</p>
      <div className="space-y-1 border-t border-border pt-1.5 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">{citationLabel}</p>
        <p>{item.citation.text}</p>
        {slug !== '' && (
          <Link
            to="/o/$slug/meetings/$id"
            params={{ slug, id: item.citation.meetingId }}
            className="inline-flex min-h-11 items-center text-xs text-link underline-offset-4 hover:underline sm:min-h-0"
          >
            {t('openMeeting')}
          </Link>
        )}
      </div>
    </li>
  );
}
