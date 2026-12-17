// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-2, #8576): 1-Click Annual PIT Finalization Pack Card inside /hr/declarations.
// Displays annual GL 3335 tie-out + 05-1/05-2/08-UQ/03-TNCN readiness, exports the 4-sheet .xlsx workbook,
// and triggers atomic batch 03/TNCN certificate reference issuance.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type HrPitAnnualPackSummary } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { HrKeyValuePanelSkeleton } from './hr/hr-skeletons.tsx';
import { ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { saveBase64File } from '../lib/save-file.ts';
import { toast } from '../lib/toast.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-w-full max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_BTN_TARGET = 'min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal';

export interface HrPitAnnualPackCardProps {
  orgSlug: string;
  summaryOverride?: HrPitAnnualPackSummary | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  selectedEntityOverride?: string | undefined;
}

export function HrPitAnnualPackCard({
  orgSlug,
  summaryOverride,
  errorOverride,
  entitiesOverride,
  selectedEntityOverride,
}: HrPitAnnualPackCardProps) {
  const t = useTranslations('hrDeclarations.pitAnnualPack');
  const f = useFormat();
  const api = orgSlug ? clientForOrg(orgSlug) : client;
  const currentYear = Number(vietnamToday().slice(0, 4));

  const [taxYear, setTaxYear] = useState<number>(() => summaryOverride?.taxYear ?? currentYear);
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const activeEntityId = selectedEntityOverride ?? legalEntityId;
  const orgSlugRef = useRef(orgSlug);
  orgSlugRef.current = orgSlug;

  const entitiesQuery = useQuery({
    queryKey: ['legalEntities', 'list', orgSlug],
    queryFn: () => api.legalEntities.list(),
    enabled: summaryOverride === undefined && entitiesOverride === undefined,
    ...ONCE,
  });

  const summaryQuery = useQuery({
    queryKey: ['hr', 'payroll', 'pitAnnual', 'summary', orgSlug, taxYear, activeEntityId],
    queryFn: () =>
      api.hr.payroll.pitAnnual.summary({
        taxYear,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
      }),
    enabled: summaryOverride === undefined && errorOverride === undefined,
    retry: false,
  });

  const exportMut = useMutation({
    onMutate: () => setActionNotice(null),
    mutationFn: async (vars: { orgSlug: string; taxYear: number; legalEntityId: string }) => {
      const res = await api.hr.payroll.pitAnnual.export({
        taxYear: vars.taxYear,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
      });
      saveBase64File({
        filename: res.filename,
        mimeType: res.mimeType,
        contentBase64: res.xlsxBase64,
      });
      return res;
    },
    onSuccess: (res, vars) => {
      if (vars.orgSlug !== orgSlugRef.current) return;
      const msg = t('downloadSuccess', { filename: res.filename });
      setActionNotice(msg);
      toast(msg);
    },
    onError: (err, vars) => {
      if (vars.orgSlug === orgSlugRef.current) toast(errorMessage(err), 'error');
    },
  });

  const batchIssueMut = useMutation({
    onMutate: () => setActionNotice(null),
    mutationFn: (vars: { orgSlug: string; taxYear: number; legalEntityId: string }) =>
      api.hr.payroll.pitFinalization.batchIssue03({
        taxYear: vars.taxYear,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
      }),
    onSuccess: (res, vars) => {
      if (vars.orgSlug !== orgSlugRef.current) return;
      const msg = t('batchIssueSuccess', {
        issued: String(res.issuedCount),
        skipped: String(res.skippedCount),
      });
      setActionNotice(msg);
      toast(msg);
      void queryClient.invalidateQueries({ queryKey: orpc.hr.declarations.pitFinalization.list.key() });
      void queryClient.invalidateQueries({ queryKey: ['hr', 'payroll', 'pitAnnual', 'summary'] });
    },
    onError: (err, vars) => {
      if (vars.orgSlug === orgSlugRef.current) toast(errorMessage(err), 'error');
    },
  });

  const scopeKey = `${orgSlug}:${taxYear}:${activeEntityId}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (scopeKey !== prevScopeKey) {
    setPrevScopeKey(scopeKey);
    setActionNotice(null);
  }
  const lastResetScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (lastResetScopeRef.current === scopeKey) return;
    lastResetScopeRef.current = scopeKey;
    exportMut.reset();
    batchIssueMut.reset();
  }, [scopeKey, exportMut, batchIssueMut]);

  const entities = entitiesOverride ?? entitiesQuery.data ?? [];
  const summary = summaryOverride ?? summaryQuery.data;
  const exportErrorForScope =
    exportMut.variables &&
    `${exportMut.variables.orgSlug}:${exportMut.variables.taxYear}:${exportMut.variables.legalEntityId}` === scopeKey
      ? exportMut.error
      : null;
  const batchErrorForScope =
    batchIssueMut.variables &&
    `${batchIssueMut.variables.orgSlug}:${batchIssueMut.variables.taxYear}:${batchIssueMut.variables.legalEntityId}` ===
      scopeKey
      ? batchIssueMut.error
      : null;
  const activeError = errorOverride ?? exportErrorForScope ?? batchErrorForScope ?? summaryQuery.error;

  const yearChoices = [
    ...new Set([currentYear + 1, currentYear, currentYear - 1, currentYear - 2, ...(summary ? [summary.taxYear] : [])]),
  ].sort((a, b) => b - a);

  const canDownload = summary ? summary.ready : !summaryQuery.isLoading && !activeError;
  const canBatchIssue = Boolean(summary && summary.missing03TncnCount > 0) && !batchIssueMut.isPending;

  const tieOutVariant = !summary
    ? 'secondary'
    : !summary.glAvailable
      ? 'outline'
      : summary.pitMatchesGl
        ? 'success'
        : 'warning';

  const tieOutText = !summary
    ? t('tieOutNoGl')
    : !summary.glAvailable
      ? t('tieOutNoGl')
      : summary.pitMatchesGl
        ? t('tieOutMatch')
        : t('tieOutMismatch');

  return (
    <Card
      className="mt-6 block min-w-0 p-4 print:hidden"
      data-testid="hr-pit-annual-pack-card"
      aria-label={t('title')}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {summary && (
          <Badge variant="outline" className="tabular-nums">
            {String(summary.taxYear)}
          </Badge>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div className="min-w-0 space-y-1">
          <Label htmlFor="hr-pit-annual-pack-year">{t('yearLabel')}</Label>
          <NativeSelect
            id="hr-pit-annual-pack-year"
            className={PHONE_SELECT_TARGET}
            value={String(taxYear)}
            onChange={(e) => setTaxYear(Number(e.target.value))}
            data-testid="hr-pit-annual-year"
          >
            {yearChoices.map((y) => (
              <NativeSelectOption key={y} value={String(y)}>
                {String(y)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {entities.length > 1 && (
          <div className="min-w-0 max-w-full space-y-1">
            <Label htmlFor="hr-pit-annual-pack-entity">{t('legalEntityLabel')}</Label>
            <NativeSelect
              id="hr-pit-annual-pack-entity"
              className={PHONE_SELECT_TARGET}
              value={activeEntityId}
              onChange={(e) => setLegalEntityId(e.target.value)}
              data-testid="hr-pit-annual-entity"
            >
              <NativeSelectOption value="">{t('defaultEntity')}</NativeSelectOption>
              {entities.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <Button
          type="button"
          className={PHONE_BTN_TARGET}
          loading={exportMut.isPending}
          disabled={!canDownload}
          onClick={() => exportMut.mutate({ orgSlug, taxYear, legalEntityId: activeEntityId })}
          data-testid="hr-pit-annual-download-btn"
        >
          {t('downloadBtn')}
        </Button>
        <Button
          type="button"
          variant="outline"
          className={PHONE_BTN_TARGET}
          loading={batchIssueMut.isPending}
          disabled={!canBatchIssue}
          onClick={() => batchIssueMut.mutate({ orgSlug, taxYear, legalEntityId: activeEntityId })}
          data-testid="hr-pit-annual-batch-03-btn"
        >
          {t('batchIssue03Btn', { count: String(summary?.missing03TncnCount ?? 0) })}
        </Button>
      </div>

      {summaryQuery.isLoading && !summary && (
        <div className="mt-4">
          <HrKeyValuePanelSkeleton
            fields={5}
            rows={2}
            testId="hr-pit-annual-pack-skeleton"
          />
        </div>
      )}

      {summary && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={summary.row051Count > 0 ? 'success' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-pit-annual-051-badge"
            >
              {t('badge051', {
                rows: String(summary.row051Count),
                months: String(summary.approvedMonths.length),
              })}
            </Badge>
            <Badge
              variant={summary.row052Count > 0 ? 'brand' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-pit-annual-052-badge"
            >
              {t('badge052', {
                rows: String(summary.row052Count),
                payouts: String(summary.contractorPayoutCount),
              })}
            </Badge>
            <Badge variant={tieOutVariant} className="tabular-nums" data-testid="hr-pit-annual-tieout">
              {tieOutText}
            </Badge>
            <Badge variant="outline" className="tabular-nums">
              {t('badgeEligible', { count: String(summary.eligibleCount) })}
            </Badge>
            <Badge variant="success" className="tabular-nums">
              {t('badgeAuthorized', { count: String(summary.authorizedCount) })}
            </Badge>
            <Badge variant="secondary" className="tabular-nums">
              {t('badgeIssued03', { count: String(summary.issued03TncnCount) })}
            </Badge>
            <Badge
              variant={summary.missing03TncnCount > 0 ? 'warning' : 'outline'}
              className="tabular-nums"
              data-testid="hr-pit-annual-missing-03-badge"
            >
              {t('badgeMissing03', { count: String(summary.missing03TncnCount) })}
            </Badge>
          </div>

          <dl className="grid grid-cols-1 gap-3 rounded-md bg-muted/30 p-3 text-sm sm:grid-cols-5">
            <div>
              <dt className="text-muted-foreground">{t('employeePitLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.employeePitTotal, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('contractorPitLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.contractorPitTotal, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('expectedTotalPitLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.expectedTotalPit, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('gl3335CreditLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.gl3335AnnualCredit, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('annualDeltaLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.annualDelta, 'VND')}</dd>
            </div>
          </dl>

          {!summary.ready && (
            <p className="text-sm text-muted-foreground">
              {t('notReadyHint', { year: String(summary.taxYear) })}
            </p>
          )}

          {summary.warnings.length > 0 && summary.ready && (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">{t('warningsTitle')}</p>
              <ul className="list-disc space-y-1 pl-5">
                {summary.warnings.map((w, idx) => (
                  <li key={`${idx}-${w}`}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <Alert className="mt-3" data-testid="hr-pit-annual-notice">
        {t('notSent')}
      </Alert>

      {actionNotice && (
        <div className="mt-3" data-testid="hr-pit-annual-action-notice">
          <Notice>{actionNotice}</Notice>
        </div>
      )}

      {activeError && (
        <div className="mt-3" data-testid="hr-pit-annual-error">
          <ErrorText>{errorMessage(activeError)}</ErrorText>
        </div>
      )}
    </Card>
  );
}
