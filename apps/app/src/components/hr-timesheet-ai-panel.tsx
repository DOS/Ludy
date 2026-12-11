// SPDX-License-Identifier: AGPL-3.0-only
// Stage 19 S19-3 (#8007): Advisory Ly AI monthly timesheet pre-freeze check panel inside HrTimesheetFreezePanel.
// Calls `hr.timesheetPeriod.aiFreezeCheck` with E1..En pseudonymized facts (zero PII or free-text notes to LLM,
// deterministic AI-off / budget-exhausted fallback). Strictly advisory: never auto-locks or auto-resolves disputes.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  HrTimesheetFreezeAiResult,
  HrTimesheetFreezeAiState,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function statusBadgeVariant(
  status: HrTimesheetFreezeAiState,
): 'brand' | 'secondary' | 'outline' | 'warning' {
  if (status === 'used') return 'brand';
  if (status === 'budget' || status === 'busy') return 'warning';
  return 'secondary';
}

export function HrTimesheetAiPanel({
  legalEntityId,
  month,
  departmentId,
  initialResultOverride,
}: {
  legalEntityId?: string | undefined;
  month: string;
  departmentId?: string | undefined;
  initialResultOverride?: HrTimesheetFreezeAiResult | null | undefined;
}) {
  const t = useTranslations('hrAttendance.timesheetFreeze.freezeAi');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const scopeKey = `${legalEntityId ?? ''}:${month}:${departmentId ?? ''}`;
  const scopeKeyRef = useRef(scopeKey);
  const sequenceIdRef = useRef(0);
  const [resultState, setResultState] = useState<{
    scopeKey: string;
    data: HrTimesheetFreezeAiResult;
  } | null>(initialResultOverride ? { scopeKey, data: initialResultOverride } : null);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    sequenceIdRef.current += 1;
  }, [scopeKey]);

  const checkM = useMutation({
    mutationFn: (vars: {
      legalEntityId?: string | undefined;
      month: string;
      departmentId?: string | undefined;
      scopeKey: string;
      sequenceId: number;
    }) =>
      client.hr.timesheetPeriod.aiFreezeCheck({
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        month: vars.month,
        ...(vars.departmentId ? { departmentId: vars.departmentId } : {}),
        language: lang,
      }),
    onSuccess: (res, variables) => {
      if (variables.sequenceId === sequenceIdRef.current && variables.scopeKey === scopeKeyRef.current) {
        setResultState({ scopeKey: variables.scopeKey, data: res });
      }
    },
  });

  const result = resultState && resultState.scopeKey === scopeKey ? resultState.data : null;

  return (
    <Card className="block space-y-3 p-4" data-testid="hr-timesheet-ai-panel">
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
          onClick={() => {
            const nextSeqId = ++sequenceIdRef.current;
            checkM.mutate({
              ...(legalEntityId ? { legalEntityId } : {}),
              month,
              ...(departmentId ? { departmentId } : {}),
              scopeKey,
              sequenceId: nextSeqId,
            });
          }}
          data-testid="hr-timesheet-ai-btn"
        >
          {checkM.isPending ? t('running') : t('runButton')}
        </Button>
      </div>

      {checkM.error && <ErrorText>{errorMessage(checkM.error)}</ErrorText>}

      {result && (
        <div
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="hr-timesheet-ai-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{t('resultHeading')}</span>
            <Badge variant={statusBadgeVariant(result.status)} data-testid="hr-timesheet-ai-status">
              {t(`status.${result.status}`)}
            </Badge>
          </div>

          {(result.status === 'off' || result.status === 'budget' || result.status === 'busy') && (
            <p
              className="rounded-md border border-border bg-background px-3 py-2 text-xs text-muted-foreground"
              data-testid="hr-timesheet-ai-fallback-note"
            >
              {t(`fallbackCta.${result.status}`)}
            </p>
          )}

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-5">
            <div>
              <dt className="text-muted-foreground">{t('counts.totalEmployees')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.totalEmployees}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.pendingCount')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.pendingCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.disputedCount')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.disputedCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.missingCheckoutEmployees')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {result.counts.missingCheckoutEmployees}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.pendingCorrectionsCount')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {result.counts.pendingCorrectionsCount}
              </dd>
            </div>
          </dl>

          <p className="text-sm text-foreground" data-testid="hr-timesheet-ai-summary">
            {result.summary}
          </p>

          {result.highlights.length > 0 && (
            <ul
              className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
              data-testid="hr-timesheet-ai-highlights"
            >
              {result.highlights.map((item, idx) => (
                <li key={`${idx}-${item}`}>{item}</li>
              ))}
            </ul>
          )}

          {result.nextActions.length > 0 && (
            <div className="space-y-1" data-testid="hr-timesheet-ai-next-actions">
              <p className="text-xs font-medium text-foreground">{t('nextActionsHeading')}</p>
              <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                {result.nextActions.map((act, idx) => (
                  <li key={`${idx}-${act}`}>{act}</li>
                ))}
              </ul>
            </div>
          )}

          {result.employees.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <p className="text-xs font-medium text-muted-foreground">{t('aliasesHeading')}</p>
              <div className="flex flex-wrap gap-1.5" data-testid="hr-timesheet-ai-aliases">
                {result.employees.slice(0, 20).map((item) => (
                  <Badge
                    key={item.employeeId}
                    variant="outline"
                    className="h-auto max-w-full whitespace-normal py-1 text-left text-xs font-normal"
                  >
                    {item.alias}: {item.displayName?.trim() || t('unnamedEmployee')}
                  </Badge>
                ))}
                {result.employees.length > 20 && (
                  <span className="self-center pl-1 text-xs text-muted-foreground">
                    +{result.employees.length - 20}
                  </span>
                )}
              </div>
            </div>
          )}

          {(result.truncated ||
            (result.counts.totalMatchingEmployees ?? result.counts.totalEmployees) >
              result.counts.totalEmployees) && (
            <p className="text-xs text-muted-foreground" data-testid="hr-timesheet-ai-truncated">
              {t('truncatedNotice', {
                shown: String(result.counts.totalEmployees),
                total: String(result.totalCount),
              })}
            </p>
          )}

          {result.promptTruncated && (
            <p className="text-xs text-muted-foreground" data-testid="hr-timesheet-ai-prompt-truncated">
              {t('promptTruncatedNotice', {
                limit: '25',
                shown: String(result.counts.totalEmployees),
              })}
            </p>
          )}

          <p className="text-xs text-muted-foreground" data-testid="hr-timesheet-ai-advisory">
            {t('advisoryNote')}
          </p>
        </div>
      )}
    </Card>
  );
}
