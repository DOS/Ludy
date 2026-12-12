// SPDX-License-Identifier: AGPL-3.0-only
// Stage 20 S20-2 (#8138): Advisory Ly AI month-over-month payroll variance digest panel inside HrPayrollVariancePanel.
// Calls `hr.payroll.runs.varianceDigest` (zero PII: D1..Dn departments & E1..En top movers only, deterministic
// AI-off / budget-exhausted fallback). Strictly advisory: HR and owner review and approve payroll.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_PAYROLL_VARIANCE_AI_MOVERS_MAX,
  type HrPayrollVarianceAiState,
  type HrPayrollVarianceDigestResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage } from '../lib/api.ts';

function statusBadgeVariant(
  status: HrPayrollVarianceAiState,
): 'brand' | 'secondary' | 'warning' {
  if (status === 'used') return 'brand';
  if (status === 'over_budget') return 'warning';
  return 'secondary';
}

export function HrPayrollVarianceAiPanel({
  runId,
  baselineRunId,
  hasBaseline,
  initialResultOverride,
}: {
  runId: string;
  baselineRunId?: string | undefined;
  hasBaseline: boolean;
  initialResultOverride?: HrPayrollVarianceDigestResult | null | undefined;
}) {
  const t = useTranslations('hrPayroll.variance.ai');
  const f = useFormat();
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const scopeKey = `${runId}:${baselineRunId ?? ''}`;
  const scopeKeyRef = useRef(scopeKey);
  const sequenceIdRef = useRef(0);
  const [resultState, setResultState] = useState<{
    scopeKey: string;
    data: HrPayrollVarianceDigestResult;
  } | null>(initialResultOverride ? { scopeKey, data: initialResultOverride } : null);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    sequenceIdRef.current += 1;
  }, [scopeKey]);

  const digestM = useMutation({
    mutationFn: (vars: {
      runId: string;
      baselineRunId?: string | undefined;
      scopeKey: string;
      sequenceId: number;
    }) =>
      client.hr.payroll.runs.varianceDigest({
        runId: vars.runId,
        ...(vars.baselineRunId ? { baselineRunId: vars.baselineRunId } : {}),
        lang,
      }),
    onSuccess: (res, variables) => {
      if (variables.sequenceId === sequenceIdRef.current && variables.scopeKey === scopeKeyRef.current) {
        setResultState({ scopeKey: variables.scopeKey, data: res });
      }
    },
  });

  const result = resultState && resultState.scopeKey === scopeKey ? resultState.data : null;

  return (
    <Card className="block space-y-3 p-4" data-testid="hr-variance-ai-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-foreground">{t('title')}</h4>
          <p className="mt-1 text-xs text-muted-foreground">
            {hasBaseline ? t('subtitle') : t('subtitleNoBaseline')}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11"
          loading={digestM.isPending}
          onClick={() => {
            const nextSeqId = ++sequenceIdRef.current;
            digestM.mutate({
              runId,
              ...(baselineRunId ? { baselineRunId } : {}),
              scopeKey,
              sequenceId: nextSeqId,
            });
          }}
          data-testid="hr-variance-ai-btn"
        >
          {digestM.isPending ? t('running') : t('runButton')}
        </Button>
      </div>

      {digestM.error && <ErrorText>{errorMessage(digestM.error)}</ErrorText>}

      {result && (
        <div
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="hr-variance-ai-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{t('resultHeading')}</span>
            <Badge variant={statusBadgeVariant(result.ai)} data-testid="hr-variance-ai-status">
              {t(`status.${result.ai}`)}
            </Badge>
          </div>

          {result.ai !== 'used' && (
            <p
              className="rounded-md border border-border bg-background px-3 py-2 text-xs text-muted-foreground"
              data-testid="hr-variance-ai-fallback-note"
            >
              {t(`fallbackCta.${result.ai}`)}
            </p>
          )}

          <p className="text-sm text-foreground" data-testid="hr-variance-ai-summary">
            {result.summary}
          </p>

          {result.highlights.length > 0 && (
            <ul
              className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
              data-testid="hr-variance-ai-highlights"
            >
              {result.highlights.map((item, idx) => (
                <li key={`${idx}-${item}`}>{item}</li>
              ))}
            </ul>
          )}

          {result.nextActions.length > 0 && (
            <div className="space-y-1" data-testid="hr-variance-ai-next-actions">
              <p className="text-xs font-medium text-foreground">{t('nextActionsHeading')}</p>
              <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                {result.nextActions.map((act, idx) => (
                  <li key={`${idx}-${act}`}>{act}</li>
                ))}
              </ul>
            </div>
          )}

          <p className="text-xs text-muted-foreground" data-testid="hr-variance-ai-scope">
            {t('scopeCounts', {
              departments: f.number(result.departmentCount),
              movers: f.number(result.moverCount),
            })}
          </p>

          {result.truncated && (
            <p className="text-xs text-muted-foreground" data-testid="hr-variance-ai-truncated">
              {t('truncatedNotice', {
                limit: f.number(HR_PAYROLL_VARIANCE_AI_MOVERS_MAX),
                total: f.number(result.moverCount),
              })}
            </p>
          )}

          <p className="text-xs text-muted-foreground" data-testid="hr-variance-ai-advisory">
            {t('advisoryNote')}
          </p>
        </div>
      )}
    </Card>
  );
}
