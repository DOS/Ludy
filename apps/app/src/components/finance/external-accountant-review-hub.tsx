// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral External Accountant Period Review & Query Hub (Wave 25-6, issue #12905).
// Aggregates Books Health, Tax Risk blockers, Document Requests, structured voucher/bank-line
// review queries, and per-entity period review sign-off inside Month-End Hub.
// Strict guardrails: 100% AGPL vendor-neutral, zero separate coworker chat drawers,
// works 100% with AI off, fail-closed orgMatchesSlug + [slug, legalEntityId, month] state reset.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PERIOD_REVIEW_SIGNOFF_STATUS_VALUES,
  type BooksHealthBand,
  type PeriodReviewQueryStatusContract,
  type PeriodReviewSignoffStatusContract,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { formatDate, formatMoney } from '../../lib/format.ts';
import {
  filterPeriodReviewQueries,
  type PeriodReviewQueryFilter,
} from '../../lib/period-review.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../../lib/stream-hook.ts';
import { toast } from '../../lib/toast.ts';
import { CardSkeleton, Empty, ErrorText, LoadError, RowsSkeleton } from '../ui.tsx';

const LINK_CLASS =
  'inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 py-2 text-xs font-medium text-link transition-colors hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function healthDeltaTone(band: BooksHealthBand): 'positive' | 'negative' | 'neutral' {
  if (band === 'healthy') return 'positive';
  if (band === 'critical') return 'negative';
  return 'neutral';
}

function queryStatusVariant(status: PeriodReviewQueryStatusContract): 'warning' | 'secondary' | 'success' {
  if (status === 'open') return 'warning';
  if (status === 'answered') return 'secondary';
  return 'success';
}

function signoffStatusVariant(status: PeriodReviewSignoffStatusContract): 'secondary' | 'warning' | 'success' {
  if (status === 'ready_for_filing') return 'success';
  if (status === 'needs_changes') return 'warning';
  return 'secondary';
}

function roleLabel(role: string | null | undefined, t: ReturnType<typeof useTranslations>): string {
  switch (role) {
    case 'external_accountant':
      return t('roles.external_accountant');
    case 'finance.chief_accountant':
      return t('roles.chief_accountant');
    case 'finance.entity_chief_accountant':
      return t('roles.entity_chief_accountant');
    case 'owner':
      return t('roles.owner');
    case 'admin':
      return t('roles.admin');
    case 'member':
      return t('roles.member');
    default:
      return t('roles.viewer');
  }
}

export interface ExternalAccountantReviewHubProps {
  slug: string;
  month: string;
  legalEntityId: string | undefined;
  ready: boolean;
  orgMatchesSlug: boolean;
  onSelectCrossAudit?: (() => void) | undefined;
}

export function ExternalAccountantReviewHub({
  slug,
  month,
  legalEntityId,
  ready,
  orgMatchesSlug,
  onSelectCrossAudit,
}: ExternalAccountantReviewHubProps) {
  const t = useTranslations('financeMonthEndHub.periodReview');
  const locale: 'en' | 'vi' = useLocale() === 'en' ? 'en' : 'vi';
  const live = useStreamLive();

  const subjectId = useId();
  const questionId = useId();
  const voucherSelectId = useId();
  const bankLineSelectId = useId();
  const signoffStatusId = useId();
  const signoffNotesId = useId();

  const [statusFilter, setStatusFilter] = useState<PeriodReviewQueryFilter>('all');
  const [subject, setSubject] = useState('');
  const [question, setQuestion] = useState('');
  const [voucherId, setVoucherId] = useState('');
  const [bankLineId, setBankLineId] = useState('');
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [signoffStatus, setSignoffStatus] = useState<PeriodReviewSignoffStatusContract>('in_review');
  const [signoffNotes, setSignoffNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Fail-closed state reset whenever [slug, legalEntityId, month] changes.
  useEffect(() => {
    setStatusFilter('all');
    setSubject('');
    setQuestion('');
    setVoucherId('');
    setBankLineId('');
    setReplyDrafts({});
    setSignoffStatus('in_review');
    setSignoffNotes('');
    setFormError(null);
  }, [slug, legalEntityId, month]);

  const queryInput = useMemo(
    () => ({
      periodYm: month,
      ...(legalEntityId ? { legalEntityId } : {}),
      locale,
    }),
    [month, legalEntityId, locale],
  );

  const summaryQuery = useQuery({
    ...orpc.financePeriodReview.summary.queryOptions({ input: queryInput }),
    enabled: ready && orgMatchesSlug,
    refetchInterval: ready && orgMatchesSlug ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const summary = summaryQuery.data;

  // Sync sign-off controls when persisted signoff loads or scope changes.
  useEffect(() => {
    if (!summary) return;
    if (summary.signoff) {
      setSignoffStatus(summary.signoff.status);
      setSignoffNotes(summary.signoff.notes ?? '');
    } else {
      setSignoffStatus('in_review');
      setSignoffNotes('');
    }
  }, [summary?.signoff?.id, summary?.signoff?.updatedAt, summary?.legalEntityId, summary?.periodYm]);

  const invalidateSummary = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.financePeriodReview.summary.key() });
  };

  const createQueryMutation = useMutation({
    mutationFn: () =>
      client.financePeriodReview.queryCreate({
        periodYm: month,
        ...(legalEntityId ? { legalEntityId } : {}),
        subject: subject.trim(),
        ...(question.trim() ? { question: question.trim() } : {}),
        ...(voucherId ? { voucherId } : {}),
        ...(bankLineId ? { bankLineId } : {}),
      }),
    onSuccess: () => {
      setSubject('');
      setQuestion('');
      setVoucherId('');
      setBankLineId('');
      setFormError(null);
      toast(t('queries.createdToast'), 'success');
      invalidateSummary();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const replyMutation = useMutation({
    mutationFn: (vars: { queryId: string; body: string }) =>
      client.financePeriodReview.queryReply({
        queryId: vars.queryId,
        ...(legalEntityId ? { legalEntityId } : {}),
        body: vars.body,
      }),
    onSuccess: (_data, vars) => {
      setReplyDrafts((prev) => ({ ...prev, [vars.queryId]: '' }));
      setFormError(null);
      toast(t('queries.repliedToast'), 'success');
      invalidateSummary();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const resolveMutation = useMutation({
    mutationFn: (vars: { queryId: string; reopen: boolean }) =>
      client.financePeriodReview.queryResolve({
        queryId: vars.queryId,
        ...(legalEntityId ? { legalEntityId } : {}),
        reopen: vars.reopen,
      }),
    onSuccess: (_data, vars) => {
      setFormError(null);
      toast(vars.reopen ? t('queries.reopenedToast') : t('queries.resolvedToast'), 'success');
      invalidateSummary();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const signoffMutation = useMutation({
    mutationFn: () =>
      client.financePeriodReview.signoffSet({
        periodYm: month,
        ...(legalEntityId ? { legalEntityId } : {}),
        status: signoffStatus,
        notes: signoffNotes.trim() || null,
      }),
    onSuccess: () => {
      setFormError(null);
      toast(t('signoff.savedToast'), 'success');
      invalidateSummary();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  if (!orgMatchesSlug) {
    return (
      <Card className="p-4" data-testid="period-review-org-loading">
        <RowsSkeleton rows={4} />
      </Card>
    );
  }

  if (summaryQuery.isError) {
    return (
      <LoadError
        error={summaryQuery.error}
        refetch={summaryQuery.refetch}
        isFetching={summaryQuery.isFetching}
      />
    );
  }

  if (!summary) {
    return (
      <div className="space-y-4" data-testid="period-review-loading">
        <CardSkeleton className="min-h-28" />
        <Card className="p-4">
          <RowsSkeleton rows={5} />
        </Card>
      </div>
    );
  }

  const voucherLabelById = new Map(
    summary.recentVouchers.map((v) => [v.id, `${v.entryDate} - ${v.description}`]),
  );
  const bankLineLabelById = new Map(
    summary.recentBankLines.map((b) => [
      b.id,
      `${b.valueDate} - ${b.description} (${formatMoney(b.amount, locale, summary.bookCurrency)})`,
    ]),
  );

  const visibleQueries = filterPeriodReviewQueries(summary.queries, statusFilter);

  const handleCreateSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!subject.trim()) {
      setFormError(t('queries.subjectRequired'));
      return;
    }
    setFormError(null);
    createQueryMutation.mutate();
  };

  const handleSignoffSubmit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    signoffMutation.mutate();
  };

  return (
    <div className="space-y-4" data-testid="period-review-hub">
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="break-words text-base font-semibold text-foreground">{t('title')}</h2>
            <p className="mt-1 break-words text-sm text-muted-foreground">{t('subtitle', { period: month })}</p>
          </div>
          {summary.signoff ? (
            <Badge
              variant={signoffStatusVariant(summary.signoff.status)}
              data-testid="period-review-signoff-badge"
            >
              {t(`signoff.status.${summary.signoff.status}`)}
            </Badge>
          ) : (
            <Badge variant="secondary" data-testid="period-review-signoff-badge">
              {t('signoff.status.not_started')}
            </Badge>
          )}
        </div>

        <StatStrip className="mt-4">
          <StatCard
            label={t('kpi.booksHealth')}
            value={
              summary.booksHealth.hasData === false || summary.booksHealth.band === 'no_data' ? (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span className="tabular-nums text-muted-foreground">--/100</span>
                  <Badge variant="secondary">{t('kpi.noDataBadge')}</Badge>
                </span>
              ) : (
                <span className="tabular-nums">
                  {summary.booksHealth.score}/100
                </span>
              )
            }
            deltaTone={healthDeltaTone(summary.booksHealth.band)}
            hint={summary.booksHealth.priorityHintText}
          />
          <StatCard
            label={t('kpi.taxRisk')}
            value={
              <span className="tabular-nums">
                {!summary.taxRisk.applicable
                  ? t('kpi.notApplicable')
                  : summary.taxRisk.band === 'no_data'
                    ? '--'
                    : String(summary.taxRisk.hardBlockerCount)}
              </span>
            }
            deltaTone={
              !summary.taxRisk.applicable || summary.taxRisk.band === 'no_data'
                ? 'neutral'
                : summary.taxRisk.hardBlockerCount > 0
                  ? 'negative'
                  : 'positive'
            }
            hint={
              !summary.taxRisk.applicable
                ? t('kpi.taxRiskGlobal')
                : summary.taxRisk.band === 'no_data'
                  ? t('kpi.noDataBadge')
                  : t('kpi.taxRiskDetail', {
                      high: String(summary.taxRisk.highCount),
                      medium: String(summary.taxRisk.mediumCount),
                    })
            }
          />
          <StatCard
            label={t('kpi.docRequests')}
            value={<span className="tabular-nums">{String(summary.documentRequests.openCount)}</span>}
            deltaTone={summary.documentRequests.overdueCount > 0 ? 'negative' : 'neutral'}
            hint={t('kpi.docRequestsDetail', {
              overdue: String(summary.documentRequests.overdueCount),
              pending: String(summary.documentRequests.receivedPendingReview),
            })}
          />
          <StatCard
            label={t('kpi.reviewQueries')}
            value={<span className="tabular-nums">{String(summary.queryCounts.open + summary.queryCounts.answered)}</span>}
            deltaTone={summary.queryCounts.open > 0 ? 'negative' : 'positive'}
            hint={t('kpi.reviewQueriesDetail', {
              open: String(summary.queryCounts.open),
              answered: String(summary.queryCounts.answered),
              resolved: String(summary.queryCounts.resolved),
            })}
          />
        </StatStrip>

        <div className="mt-4 flex flex-wrap gap-2">
          {summary.taxRisk.applicable && onSelectCrossAudit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={onSelectCrossAudit}
            >
              {t('links.openTaxRisk')}
            </Button>
          )}
          <Link to="/$slug/bank" params={{ slug }} search={{ month }} className={LINK_CLASS}>
            {t('links.openBank')}
          </Link>
          <Link to="/$slug/vouchers" params={{ slug }} className={LINK_CLASS}>
            {t('links.openVouchers')}
          </Link>
        </div>
      </Card>

      {formError && <ErrorText>{formError}</ErrorText>}

      {/* Per-entity period review sign-off */}
      <Card className="p-4" data-testid="period-review-signoff-card">
        <div className="mb-3">
          <h3 className="text-sm font-semibold text-foreground">{t('signoff.title')}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('signoff.subtitle')}</p>
        </div>

        {summary.signoff && (
          <div className="mb-4 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={signoffStatusVariant(summary.signoff.status)}>
                {t(`signoff.status.${summary.signoff.status}`)}
              </Badge>
              <span>
                {t('signoff.lastUpdated', {
                  role: roleLabel(summary.signoff.reviewerRole, t),
                  date: formatDate(summary.signoff.signedAt, locale),
                })}
              </span>
            </div>
            {summary.signoff.notes && (
              <p className="mt-2 whitespace-pre-wrap break-words text-sm text-foreground">{summary.signoff.notes}</p>
            )}
          </div>
        )}

        {summary.canSignOff ? (
          <form onSubmit={handleSignoffSubmit} className="space-y-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={signoffStatusId}>{t('signoff.statusLabel')}</Label>
                <NativeSelect
                  id={signoffStatusId}
                  value={signoffStatus}
                  onChange={(e) => setSignoffStatus(e.target.value as PeriodReviewSignoffStatusContract)}
                  className="min-h-11 w-full"
                  data-testid="period-review-signoff-status-select"
                >
                  {PERIOD_REVIEW_SIGNOFF_STATUS_VALUES.map((st) => (
                    <NativeSelectOption key={st} value={st}>
                      {t(`signoff.status.${st}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={signoffNotesId}>{t('signoff.notesLabel')}</Label>
                <Textarea
                  id={signoffNotesId}
                  value={signoffNotes}
                  onChange={(e) => setSignoffNotes(e.target.value)}
                  placeholder={t('signoff.notesPlaceholder')}
                  rows={2}
                  maxLength={2000}
                  data-testid="period-review-signoff-notes"
                />
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                type="submit"
                className="min-h-11"
                disabled={signoffMutation.isPending}
                data-testid="period-review-signoff-save"
              >
                {signoffMutation.isPending ? t('signoff.saving') : t('signoff.saveAction')}
              </Button>
            </div>
          </form>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="period-review-signoff-readonly">
            {t('signoff.readOnlyNotice')}
          </p>
        )}
      </Card>

      {/* Structured voucher / bank-line review queries */}
      <Card className="p-4" data-testid="period-review-queries-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="break-words text-sm font-semibold text-foreground">{t('queries.title')}</h3>
            <p className="mt-0.5 break-words text-xs text-muted-foreground">{t('queries.subtitle')}</p>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('queries.filterLabel')}>
            {(['all', 'open', 'answered', 'resolved'] as const).map((key) => {
              const active = statusFilter === key;
              return (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  className="min-h-11"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(key)}
                  data-testid={`period-review-filter-${key}`}
                >
                  {t(`queries.filter.${key}`)}
                </Button>
              );
            })}
          </div>
        </div>

        {summary.canWriteQueries && (
          <form
            onSubmit={handleCreateSubmit}
            className="mt-4 space-y-3 rounded-lg border border-border bg-muted/20 p-3"
            data-testid="period-review-create-form"
          >
            <div className="space-y-1.5">
              <Label htmlFor={subjectId}>{t('queries.subjectLabel')}</Label>
              <Input
                id={subjectId}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder={t('queries.subjectPlaceholder')}
                maxLength={240}
                className="min-h-11"
                data-testid="period-review-subject-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={questionId}>{t('queries.questionLabel')}</Label>
              <Textarea
                id={questionId}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder={t('queries.questionPlaceholder')}
                rows={2}
                maxLength={4000}
                data-testid="period-review-question-input"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={voucherSelectId}>{t('queries.voucherLabel')}</Label>
                <NativeSelect
                  id={voucherSelectId}
                  value={voucherId}
                  onChange={(e) => setVoucherId(e.target.value)}
                  className="min-h-11 w-full min-w-0"
                  data-testid="period-review-voucher-select"
                >
                  <NativeSelectOption value="">{t('queries.noneLinked')}</NativeSelectOption>
                  {summary.recentVouchers.map((v) => (
                    <NativeSelectOption key={v.id} value={v.id}>
                      {v.entryDate} - {v.description}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={bankLineSelectId}>{t('queries.bankLineLabel')}</Label>
                <NativeSelect
                  id={bankLineSelectId}
                  value={bankLineId}
                  onChange={(e) => setBankLineId(e.target.value)}
                  className="min-h-11 w-full min-w-0"
                  data-testid="period-review-bank-line-select"
                >
                  <NativeSelectOption value="">{t('queries.noneLinked')}</NativeSelectOption>
                  {summary.recentBankLines.map((b) => (
                    <NativeSelectOption key={b.id} value={b.id}>
                      {b.valueDate} - {b.description} ({formatMoney(b.amount, locale, summary.bookCurrency)})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="flex justify-end">
              <Button
                type="submit"
                className="min-h-11"
                disabled={createQueryMutation.isPending}
                data-testid="period-review-create-submit"
              >
                {createQueryMutation.isPending ? t('queries.creating') : t('queries.createAction')}
              </Button>
            </div>
          </form>
        )}

        <div className="mt-4 space-y-3" data-testid="period-review-query-list">
          {visibleQueries.length === 0 ? (
            <Empty title={t('queries.empty')} />
          ) : (
            visibleQueries.map((q) => {
              const draft = replyDrafts[q.id] ?? '';
              const voucherLabel = q.voucherId ? voucherLabelById.get(q.voucherId) : undefined;
              const bankLineLabel = q.bankLineId ? bankLineLabelById.get(q.bankLineId) : undefined;
              return (
                <article
                  key={q.id}
                  className="rounded-lg border border-border p-3"
                  data-testid={`period-review-query-${q.id}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={queryStatusVariant(q.status)}>{t(`queries.status.${q.status}`)}</Badge>
                        <h4 className="min-w-0 break-words text-sm font-medium text-foreground">{q.subject}</h4>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t('queries.createdAt', { date: formatDate(q.createdAt, locale) })}
                      </p>
                    </div>
                    {summary.canWriteQueries && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11"
                        disabled={resolveMutation.isPending}
                        onClick={() => resolveMutation.mutate({ queryId: q.id, reopen: q.status === 'resolved' })}
                        data-testid={`period-review-toggle-resolve-${q.id}`}
                      >
                        {q.status === 'resolved' ? t('queries.reopenAction') : t('queries.resolveAction')}
                      </Button>
                    )}
                  </div>

                  {q.question && (
                    <p className="mt-2 whitespace-pre-wrap break-words text-sm text-foreground">{q.question}</p>
                  )}

                  {(q.voucherId || q.bankLineId) && (
                    <div className="mt-2 flex flex-wrap gap-2 text-xs text-muted-foreground">
                      {q.voucherId && (
                        <span className="max-w-full break-words rounded-md bg-muted px-2 py-1">
                          {t('queries.pinnedVoucher')}: {voucherLabel ?? t('queries.linkedRecord')}
                        </span>
                      )}
                      {q.bankLineId && (
                        <span className="max-w-full break-words rounded-md bg-muted px-2 py-1">
                          {t('queries.pinnedBankLine')}: {bankLineLabel ?? t('queries.linkedRecord')}
                        </span>
                      )}
                    </div>
                  )}

                  {q.replies.length > 0 && (
                    <ul className="mt-3 space-y-2 border-l-2 border-border pl-3">
                      {q.replies.map((reply) => (
                        <li key={reply.id} className="text-sm">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">{roleLabel(reply.authorRole, t)}</span>
                            <span>{formatDate(reply.createdAt, locale)}</span>
                          </div>
                          <p className="mt-0.5 whitespace-pre-wrap break-words text-foreground">{reply.body}</p>
                        </li>
                      ))}
                    </ul>
                  )}

                  {summary.canWriteQueries && q.status !== 'resolved' && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = draft.trim();
                        if (!trimmed) return;
                        replyMutation.mutate({ queryId: q.id, body: trimmed });
                      }}
                      className="mt-3 flex flex-col gap-2 sm:flex-row"
                    >
                      <Input
                        value={draft}
                        onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [q.id]: e.target.value }))}
                        placeholder={t('queries.replyPlaceholder')}
                        aria-label={t('queries.replyAriaLabel', { subject: q.subject })}
                        maxLength={4000}
                        className="min-h-11 flex-1"
                        data-testid={`period-review-reply-input-${q.id}`}
                      />
                      <Button
                        type="submit"
                        size="sm"
                        className={cn('min-h-11 shrink-0')}
                        disabled={replyMutation.isPending || !draft.trim()}
                        data-testid={`period-review-reply-submit-${q.id}`}
                      >
                        {t('queries.replyAction')}
                      </Button>
                    </form>
                  )}
                </article>
              );
            })
          )}
        </div>
      </Card>

      <p className="text-xs text-subtle-foreground" data-testid="period-review-ai-off-note">
        {t('aiOffNote')}
      </p>
    </div>
  );
}
