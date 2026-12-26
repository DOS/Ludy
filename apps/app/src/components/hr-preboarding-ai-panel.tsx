// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17C (#7796, S17-3): Advisory Ly AI pre-boarding readiness panel inside HrPreboardingPanel.
// Calls `hr.preboarding.aiReadiness` with C1..Cn pseudonymized flags (zero PII to LLM, deterministic AI-off fallback).
// Strictly advisory: never auto-approves invites or auto-creates payroll_employee records.
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  HrPreboardingAiReadinessResult,
  HrPreboardingAiState,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { toast } from '../lib/toast.ts';

function statusBadgeVariant(
  status: HrPreboardingAiState,
): 'brand' | 'secondary' | 'outline' | 'warning' {
  if (status === 'used') return 'brand';
  if (status === 'budget' || status === 'busy') return 'warning';
  return 'secondary';
}

export function HrPreboardingAiPanel({
  initialResultOverride,
}: {
  initialResultOverride?: HrPreboardingAiReadinessResult | null | undefined;
}) {
  const t = useTranslations('hrPreboarding.aiReadiness');
  const tPreboard = useTranslations('hrPreboarding');
  const tRecruit = useTranslations('hrRecruiting');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const [result, setResult] = useState<HrPreboardingAiReadinessResult | null>(
    initialResultOverride ?? null,
  );

  const checkM = useMutation({
    mutationFn: () =>
      client.hr.preboarding.aiReadiness({
        language: lang,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setResult(res);
      toast(tPreboard('toast.readinessReady'), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  return (
    <section className="mt-4 space-y-3 border-t border-border pt-4" data-testid="hr-preboarding-ai-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          loading={checkM.isPending}
          onClick={() => checkM.mutate()}
          data-testid="hr-preboarding-ai-btn"
        >
          {checkM.isPending ? t('running') : t('runButton')}
        </Button>
      </div>

      {checkM.error && <ErrorText>{errorMessage(checkM.error)}</ErrorText>}

      {result && (
        <div
          className="space-y-3 rounded-lg bg-muted/30 p-3"
          data-testid="hr-preboarding-ai-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{t('resultHeading')}</span>
            <Badge variant={statusBadgeVariant(result.status)} data-testid="hr-preboarding-ai-status">
              {t(`status.${result.status}`)}
            </Badge>
          </div>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-6">
            <div>
              <dt className="text-muted-foreground">{t('counts.total')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.totalInvites}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.readyToApprove')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.readyToApproveCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.submittedIncomplete')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {result.counts.submittedIncompleteCount}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.pending')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.pendingCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.expiresSoon')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.expiresSoonCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.missingFields')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {result.counts.missingCccdCount + result.counts.missingBankCount}
              </dd>
            </div>
          </dl>

          <p className="text-sm text-foreground" data-testid="hr-preboarding-ai-summary">
            {result.summary}
          </p>

          {result.highlights.length > 0 && (
            <ul
              className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
              data-testid="hr-preboarding-ai-highlights"
            >
              {result.highlights.map((item, idx) => (
                <li key={`${idx}-${item}`}>{item}</li>
              ))}
            </ul>
          )}

          {result.nextActions.length > 0 && (
            <div className="space-y-1" data-testid="hr-preboarding-ai-next-actions">
              <p className="text-xs font-medium text-foreground">{t('nextActionsHeading')}</p>
              <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                {result.nextActions.map((act, idx) => (
                  <li key={`${idx}-${act}`}>{act}</li>
                ))}
              </ul>
            </div>
          )}

          {(result.invites.length > 0 || (result.employees?.length ?? 0) > 0) && (
            <div className="space-y-1.5 pt-1">
              <p className="text-xs font-medium text-muted-foreground">{t('aliasesHeading')}</p>
              <div className="flex flex-wrap gap-1.5" data-testid="hr-preboarding-ai-aliases">
                {result.invites.slice(0, 20).map((item) => (
                  <Badge
                    key={item.inviteId}
                    variant="outline"
                    className="max-w-full whitespace-normal text-left text-xs font-normal"
                  >
                    {item.alias}: {item.displayName?.trim() || t('unnamedCandidate')}
                  </Badge>
                ))}
                {(result.employees ?? []).slice(0, 20).map((emp) => (
                  <Badge
                    key={emp.employeeId}
                    variant="outline"
                    className="max-w-full whitespace-normal text-left text-xs font-normal"
                  >
                    {emp.alias}: {emp.displayName.trim() || t('unnamedCandidate')}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {(result.truncated ||
            (result.counts.totalMatchingInvites ?? result.counts.totalInvites) >
              result.counts.totalInvites) && (
            <p className="text-xs text-muted-foreground" data-testid="hr-preboarding-ai-truncated">
              {t('truncatedNotice', {
                shown: String(result.counts.totalInvites),
                total: String(result.totalCount),
              })}
            </p>
          )}

          {result.promptTruncated && (
            <p className="text-xs text-muted-foreground" data-testid="hr-preboarding-ai-prompt-truncated">
              {t('promptTruncatedNotice', {
                limit: '25',
                shown: String(result.counts.totalInvites),
              })}
            </p>
          )}

          <p className="text-xs text-muted-foreground" data-testid="hr-preboarding-ai-advisory">
            {t('advisoryNote')}
          </p>
        </div>
      )}
    </section>
  );
}
