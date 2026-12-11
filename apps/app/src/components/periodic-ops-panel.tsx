// SPDX-License-Identifier: AGPL-3.0-only
// Unified Batch Periodic Operations Runner panel (Wave 69b, Refs #8103):
// Shows the 4 monthly periodic tasks (fixed-asset depreciation TK 214, prepaid/CCDC allocation TK 242,
// recurring fixed expenses, and bank/FX review) with semantic status badges and estimated amounts.
// The 1-click runner ONLY prepares proposals via existing proposal-only routes (inbox.request for
// finance.depreciation.record and financeExpenseBudgets.generateDrafts); it NEVER posts to the ledger.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  DEPRECIATION_COMMAND,
  type PeriodicOpsStep,
  type PeriodicOpsStepKey,
  type PeriodicOpsStepStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { CardSkeleton, LoadError, MoneyText } from './ui.tsx';

const LINK_CLASS = 'inline-flex min-h-11 items-center text-sm font-medium text-link hover:underline';

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface StepOutcome {
  kind: 'created' | 'skipped' | 'error';
  message: string;
  proposalId?: string | undefined;
}

interface BatchRunOutcome {
  depreciation: StepOutcome | null;
  recurring: StepOutcome | null;
}

function stepBadgeVariant(status: PeriodicOpsStepStatus): 'success' | 'warning' | 'secondary' {
  if (status === 'done') return 'success';
  if (status === 'action_needed') return 'warning';
  return 'secondary';
}

function StepActionLink({
  stepKey,
  month,
  slug,
  label,
}: {
  stepKey: PeriodicOpsStepKey;
  month: string;
  slug: string;
  label: string;
}) {
  const params = { slug };
  switch (stepKey) {
    case 'depreciation_fixed_assets':
    case 'allocation_prepaid_tools':
      return (
        <Link to="/o/$slug/fixed-assets" params={params} className={LINK_CLASS} data-testid={`periodic-step-link-${stepKey}`}>
          {label}
        </Link>
      );
    case 'recurring_expenses':
      return (
        <Link to="/o/$slug/budgets" params={params} className={LINK_CLASS} data-testid={`periodic-step-link-${stepKey}`}>
          {label}
        </Link>
      );
    case 'bank_and_fx_review':
      return (
        <Link
          to="/o/$slug/bank"
          params={params}
          search={{ month }}
          className={LINK_CLASS}
          data-testid={`periodic-step-link-${stepKey}`}
        >
          {label}
        </Link>
      );
  }
}

export function PeriodicOpsPanel({
  month,
  legalEntityId,
  slug,
  canRun,
}: {
  month: string;
  legalEntityId?: string | undefined;
  slug: string;
  canRun: boolean;
}) {
  const t = useTranslations('financeMonthEndHub.periodicOps');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const live = useStreamLive();
  const [batchOutcome, setBatchOutcome] = useState<BatchRunOutcome | null>(null);

  useEffect(() => {
    setBatchOutcome(null);
  }, [month, legalEntityId]);

  const checklistQuery = useQuery({
    ...orpc.financePeriodic.checklist.queryOptions({
      input: {
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const runBatchMutation = useMutation({
    mutationFn: async (flags: { canPrepareDepreciation: boolean; canGenerateRecurring: boolean }): Promise<BatchRunOutcome> => {
      let depreciation: StepOutcome | null = null;
      let recurring: StepOutcome | null = null;

      if (flags.canPrepareDepreciation) {
        try {
          const res = await client.inbox.request({
            command: DEPRECIATION_COMMAND,
            idempotencyKey: generateIdempotencyKey(),
            input: {
              month,
              ...(legalEntityId ? { legalEntityId } : {}),
            },
          });
          depreciation = {
            kind: 'created',
            message: t('result.depreciationCreated'),
            proposalId: res.proposalId,
          };
        } catch (err) {
          depreciation = {
            kind: 'error',
            message: t('result.depreciationError', { message: errorMessage(err) }),
          };
        }
      }

      if (flags.canGenerateRecurring) {
        try {
          const res = await client.financeExpenseBudgets.generateDrafts({
            month,
            ...(legalEntityId ? { legalEntityId } : {}),
          });
          recurring =
            res.created.length > 0
              ? {
                  kind: 'created',
                  message: t('result.recurringCreated', {
                    created: String(res.created.length),
                    skipped: String(res.skipped.length),
                    failed: String(res.failed.length),
                  }),
                }
              : {
                  kind: 'skipped',
                  message: t('result.recurringSkipped', { skipped: String(res.skipped.length) }),
                };
        } catch (err) {
          recurring = {
            kind: 'error',
            message: t('result.recurringError', { message: errorMessage(err) }),
          };
        }
      }

      return { depreciation, recurring };
    },
    onSuccess: (outcome) => {
      setBatchOutcome(outcome);
      void queryClient.invalidateQueries({ queryKey: orpc.financePeriodic.checklist.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthClose.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.inbox.key() });
    },
  });

  const data = checklistQuery.data;

  const renderStepDetail = (step: PeriodicOpsStep) => {
    if (step.key === 'bank_and_fx_review' && step.status === 'done') {
      return <span className="text-xs text-muted-foreground">{t('steps.bank_and_fx_review.doneHint')}</span>;
    }
    if (step.count === 0 && step.estimatedAmount === null) {
      return null;
    }
    return (
      <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        {step.count > 0 && <span>{t(`steps.${step.key}.count`, { count: String(step.count) })}</span>}
        {step.estimatedAmount !== null && (
          <span>
            {t('estimatedLabel')}:{' '}
            <MoneyText className="font-medium text-foreground">{formatMoney(step.estimatedAmount, locale, 'VND')}</MoneyText>
          </span>
        )}
      </div>
    );
  };

  return (
    <Card className="p-4" data-testid="periodic-ops-panel">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('subtitle', { month })}</p>
        </div>
        {data && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" data-testid="periodic-ops-summary-badge">
              {t('summaryCounts', { done: String(data.doneCount), open: String(data.actionNeededCount) })}
            </Badge>
            {canRun && data.canRunBatch && (
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                loading={runBatchMutation.isPending}
                disabled={runBatchMutation.isPending}
                onClick={() =>
                  runBatchMutation.mutate({
                    canPrepareDepreciation: data.canPrepareDepreciation,
                    canGenerateRecurring: data.canGenerateRecurring,
                  })
                }
                data-testid="periodic-ops-run-batch"
              >
                {runBatchMutation.isPending ? t('runningBatch') : t('runBatchButton')}
              </Button>
            )}
          </div>
        )}
      </div>

      {checklistQuery.isError && (
        <LoadError
          error={checklistQuery.error}
          refetch={checklistQuery.refetch}
          isFetching={checklistQuery.isFetching}
        />
      )}

      {!data && !checklistQuery.isError && <CardSkeleton />}

      {data && (
        <>
          <ul className="divide-y divide-border" data-testid="periodic-ops-steps">
            {data.steps.map((step) => (
              <li
                key={step.key}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5"
                data-testid={`periodic-step-${step.key}`}
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <Badge variant={stepBadgeVariant(step.status)} data-testid={`periodic-step-status-${step.key}`}>
                    {t(`status.${step.status}`)}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">{t(`steps.${step.key}.title`)}</div>
                    {renderStepDetail(step)}
                  </div>
                </div>
                <StepActionLink
                  stepKey={step.key}
                  month={month}
                  slug={slug}
                  label={t(`steps.${step.key}.link`)}
                />
              </li>
            ))}
          </ul>

          {data.depreciationPendingProposalId && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
              <span className="text-foreground">{t('result.depreciationCreated')}</span>
              <Link
                to="/o/$slug/inbox/$id"
                params={{ slug, id: data.depreciationPendingProposalId }}
                className={LINK_CLASS}
                data-testid="periodic-pending-depreciation-link"
              >
                {t('viewPendingDepreciation')}
              </Link>
            </div>
          )}

          {!canRun && data.canRunBatch && (
            <p className="mt-3 text-xs text-muted-foreground" data-testid="periodic-ops-viewer-hint">
              {t('viewerHint')}
            </p>
          )}

          {batchOutcome && (
            <div
              role="status"
              className="mt-3 space-y-1.5 rounded-md border border-border bg-muted/40 p-3 text-xs"
              data-testid="periodic-ops-batch-result"
            >
              <div className="font-semibold text-foreground">{t('result.title')}</div>
              {batchOutcome.depreciation && (
                <p className={batchOutcome.depreciation.kind === 'error' ? 'text-destructive' : 'text-foreground'}>
                  {batchOutcome.depreciation.message}
                </p>
              )}
              {batchOutcome.recurring && (
                <p className={batchOutcome.recurring.kind === 'error' ? 'text-destructive' : 'text-foreground'}>
                  {batchOutcome.recurring.message}
                </p>
              )}
              <div className="pt-1">
                <Link
                  to="/o/$slug/inbox"
                  params={{ slug }}
                  search={{ status: 'pending' }}
                  className={LINK_CLASS}
                  data-testid="periodic-ops-inbox-link"
                >
                  {t('goToInbox')}
                </Link>
              </div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
