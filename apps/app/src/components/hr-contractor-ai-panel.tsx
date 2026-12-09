// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16C (#7408, S16-3): Advisory Ly AI compliance panel inside HrContractorsWorkspace.
// Calls `hr.contractors.aiCheck` with C1..Cn pseudonymized flags (zero PII/amounts to LLM, deterministic AI-off fallback).
// Strictly advisory: never mutates payouts, commitments, or approvals.
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrContractorAiCheckResult,
  type HrContractorAiState,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';

function statusBadgeVariant(status: HrContractorAiState): 'brand' | 'secondary' | 'outline' | 'warning' {
  if (status === 'used') return 'brand';
  if (status === 'budget' || status === 'busy') return 'warning';
  return 'secondary';
}

export function HrContractorAiPanel({
  legalEntityId,
  initialResultOverride,
}: {
  legalEntityId?: string | undefined;
  initialResultOverride?: HrContractorAiCheckResult | null | undefined;
}) {
  const t = useTranslations('hrPayroll.contractors.aiCheck');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const [taxYear, setTaxYear] = useState(() => vietnamToday().slice(0, 4));
  const [result, setResult] = useState<HrContractorAiCheckResult | null>(initialResultOverride ?? null);

  const checkM = useMutation({
    mutationFn: (year: number) =>
      client.hr.contractors.aiCheck({
        taxYear: year,
        language: lang,
        ...(legalEntityId ? { legalEntityId } : {}),
      }),
    onSuccess: (res) => setResult(res),
  });

  const validYear = /^\d{4}$/.test(taxYear) && Number(taxYear) >= 2020 && Number(taxYear) <= 2100;

  return (
    <Card className="mt-6 block space-y-4 p-4" data-testid="hr-contractor-ai-panel">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="hr-contractor-ai-year">{t('taxYear')}</Label>
            <Input
              id="hr-contractor-ai-year"
              inputMode="numeric"
              maxLength={4}
              className={`w-24 ${PHONE_INPUT_TARGET}`}
              value={taxYear}
              onChange={(e) => setTaxYear(e.target.value.replaceAll(/\D/g, '').slice(0, 4))}
              data-testid="hr-contractor-ai-year"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            loading={checkM.isPending}
            disabled={!validYear}
            onClick={() => checkM.mutate(Number(taxYear))}
            data-testid="hr-contractor-ai-check-btn"
          >
            {checkM.isPending ? t('running') : t('runButton')}
          </Button>
        </div>
      </div>

      {checkM.error && <ErrorText>{errorMessage(checkM.error)}</ErrorText>}

      {result && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid="hr-contractor-ai-result">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">
              {t('resultHeading', { year: String(result.taxYear) })}
            </span>
            <Badge variant={statusBadgeVariant(result.status)} data-testid="hr-contractor-ai-status">
              {t(`status.${result.status}`)}
            </Badge>
          </div>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-6">
            <div>
              <dt className="text-muted-foreground">{t('counts.total')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.totalContractors}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.active08Ck')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.active08CkCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.missingTaxCode')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.missingTaxCodeCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.missingNationalId')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.missingNationalIdCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.overThreshold')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {result.counts.over2MTaxableWithoutExemptionCount + result.counts.nonResidentZeroPitCount}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('counts.splitWarnings')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{result.counts.monthlySplitWarningCount}</dd>
            </div>
          </dl>

          <p className="text-sm text-foreground" data-testid="hr-contractor-ai-summary">
            {result.summary}
          </p>

          {result.highlights.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="hr-contractor-ai-highlights">
              {result.highlights.map((item, idx) => (
                <li key={`${idx}-${item}`}>{item}</li>
              ))}
            </ul>
          )}

          {result.contractors.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1" data-testid="hr-contractor-ai-aliases">
              {result.contractors.slice(0, 20).map((c) => (
                <Badge key={c.contractorId} variant="outline" className="text-xs font-normal">
                  {c.alias}: {c.displayName}
                </Badge>
              ))}
            </div>
          )}

          {(result.truncated ||
            (result.counts.totalMatchingContractors ?? result.counts.totalContractors) >
              result.counts.totalContractors) && (
            <p className="text-xs text-muted-foreground" data-testid="hr-contractor-ai-truncated">
              {t('truncatedNotice', {
                shown: String(result.counts.totalContractors),
                total: String(result.counts.totalMatchingContractors ?? result.counts.totalContractors),
              })}
            </p>
          )}

          {result.promptTruncated && (
            <p className="text-xs text-muted-foreground" data-testid="hr-contractor-ai-prompt-truncated">
              {t('promptTruncatedNotice', {
                limit: '60',
                shown: String(result.counts.totalContractors),
              })}
            </p>
          )}

          <p className="text-xs text-muted-foreground" data-testid="hr-contractor-ai-advisory">
            {t('advisoryNote')}
          </p>
        </div>
      )}
    </Card>
  );
}
