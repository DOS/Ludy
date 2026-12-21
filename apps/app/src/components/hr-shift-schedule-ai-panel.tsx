// SPDX-License-Identifier: AGPL-3.0-only
// Stage 18 S18-3 (#7866): Advisory Ly AI weekly shift schedule check panel inside HrShiftsPanel.
// Calls `hr.shifts.aiScheduleCheck` with E1..En pseudonymized facts (zero PII to LLM, deterministic AI-off fallback).
// Strictly advisory: never auto-publishes draft shifts or auto-approves open-shift claims.
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  HrShiftScheduleAiResult,
  HrShiftScheduleAiState,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function statusBadgeVariant(
  status: HrShiftScheduleAiState,
): 'brand' | 'secondary' | 'outline' | 'warning' {
  if (status === 'used') return 'brand';
  if (status === 'budget' || status === 'busy') return 'warning';
  return 'secondary';
}

export function HrShiftScheduleAiPanel({
  legalEntityId,
  weekStart,
  departmentId,
  workLocationId,
  workLocationName,
  initialResultOverride,
}: {
  legalEntityId?: string | undefined;
  weekStart: string;
  departmentId?: string | undefined;
  workLocationId?: string | undefined;
  workLocationName?: string | undefined;
  initialResultOverride?: HrShiftScheduleAiResult | null | undefined;
}) {
  const t = useTranslations('hrAttendance.shifts.scheduleAi');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const scopeKey = `${legalEntityId ?? ''}:${weekStart}:${departmentId ?? ''}:${workLocationId ?? ''}`;
  const [resultState, setResultState] = useState<{
    scopeKey: string;
    data: HrShiftScheduleAiResult;
  } | null>(initialResultOverride ? { scopeKey, data: initialResultOverride } : null);

  const checkM = useMutation({
    mutationFn: () =>
      client.hr.shifts.aiScheduleCheck({
        ...(legalEntityId ? { legalEntityId } : {}),
        weekStart,
        ...(departmentId ? { departmentId } : {}),
        ...(workLocationId ? { workLocationId } : {}),
        language: lang,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg(), startedScopeKey: scopeKey }),
    onSuccess: (res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setResultState({ scopeKey: ctx?.startedScopeKey ?? scopeKey, data: res });
    },
  });

  const result = resultState && resultState.scopeKey === scopeKey ? resultState.data : null;

  return (
    <Card className="block space-y-3 p-4" data-testid="hr-shift-schedule-ai-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {workLocationName && (
              <Badge variant="outline" data-testid="hr-shift-schedule-ai-branch-badge">
                {workLocationName}
              </Badge>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          loading={checkM.isPending}
          onClick={() => checkM.mutate()}
          data-testid="hr-shift-schedule-ai-btn"
        >
          {t('runButton')}
        </Button>
      </div>

      {checkM.error && <ErrorText>{errorMessage(checkM.error)}</ErrorText>}

      {result && (
        <div
          className="space-y-3 rounded-lg bg-muted/30 p-3"
          data-testid="hr-shift-schedule-ai-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{t('resultHeading')}</span>
            <Badge variant={statusBadgeVariant(result.status)} data-testid="hr-shift-schedule-ai-status">
              {t(`status.${result.status}`)}
            </Badge>
          </div>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-5">
            <div>
              <dt className="text-muted-foreground">{t('counts.totalAssignments')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.totalAssignments}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.draftCount')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.draftCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.unfilledSlots')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.unfilledSlotsCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.restConflicts')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.restConflictCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.nearOtCap')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.nearOtCapCount}</dd>
            </div>
            {result.counts.understaffedGapsCount !== undefined && (
              <div>
                <dt className="text-muted-foreground">{t('counts.understaffedGaps')}</dt>
                <dd className="font-medium tabular-nums text-foreground">
                  {result.counts.understaffedGapsCount}
                </dd>
              </div>
            )}
            {result.counts.crossBranchFloaterCount !== undefined && (
              <div>
                <dt className="text-muted-foreground">{t('counts.crossBranchFloaters')}</dt>
                <dd className="font-medium tabular-nums text-foreground">
                  {result.counts.crossBranchFloaterCount}
                </dd>
              </div>
            )}
          </dl>

          <p className="text-sm text-foreground" data-testid="hr-shift-schedule-ai-summary">
            {result.summary}
          </p>

          {result.highlights.length > 0 && (
            <ul
              className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
              data-testid="hr-shift-schedule-ai-highlights"
            >
              {result.highlights.map((item, idx) => (
                <li key={`${idx}-${item}`}>{item}</li>
              ))}
            </ul>
          )}

          {result.nextActions.length > 0 && (
            <div className="space-y-1" data-testid="hr-shift-schedule-ai-next-actions">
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
              <div className="flex flex-wrap gap-1.5" data-testid="hr-shift-schedule-ai-aliases">
                {result.employees.slice(0, 20).map((item) => (
                  <Badge
                    key={item.employeeId}
                    variant={item.isCrossBranchFloater ? 'secondary' : 'outline'}
                    className="max-w-full whitespace-normal text-left text-xs font-normal"
                  >
                    {item.alias}: {item.displayName?.trim() || t('unnamedEmployee')}
                    {item.isCrossBranchFloater ? ` (${t('floaterTag')})` : ''}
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
            <p className="text-xs text-muted-foreground" data-testid="hr-shift-schedule-ai-truncated">
              {t('truncatedNotice', {
                shown: String(result.counts.totalEmployees),
                total: String(result.totalCount),
              })}
            </p>
          )}

          {result.promptTruncated && (
            <p className="text-xs text-muted-foreground" data-testid="hr-shift-schedule-ai-prompt-truncated">
              {t('promptTruncatedNotice', {
                limit: '25',
                shown: String(result.counts.totalEmployees),
              })}
            </p>
          )}

          <p className="text-xs text-muted-foreground" data-testid="hr-shift-schedule-ai-advisory">
            {t('advisoryNote')}
          </p>
        </div>
      )}
    </Card>
  );
}
