// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-2, #8528): 1-Click Monthly Filing Pack Card inside /hr/declarations.
// Displays readiness counts (D02-LT, 05/KK-TNCN, PIT 3335 GL tie-out) and exports the audited 3-sheet .xlsx workbook.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type HrFilingPackSummary } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { HrHubSkeleton } from './hr/hr-skeletons.tsx';
import { DataTable, ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage } from '../lib/api.ts';
import { saveBase64File } from '../lib/save-file.ts';
import { toast } from '../lib/toast.ts';

const MONTH_RE = /^(20\d{2})-(0[1-9]|1[0-2])$/;
const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-w-full max-md:min-h-11 [&_select]:max-md:min-h-11';
const NUM = 'text-right tabular-nums';

export interface HrFilingPackCardProps {
  orgSlug: string;
  summaryOverride?: HrFilingPackSummary | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  selectedEntityOverride?: string | undefined;
}

export function HrFilingPackCard({
  orgSlug,
  summaryOverride,
  errorOverride,
  entitiesOverride,
  selectedEntityOverride,
}: HrFilingPackCardProps) {
  const t = useTranslations('hrDeclarations.filingPack');
  const f = useFormat();
  const api = orgSlug ? clientForOrg(orgSlug) : client;

  const [month, setMonth] = useState(() => summaryOverride?.month ?? vietnamToday().slice(0, 7));
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  const monthValid = MONTH_RE.test(month);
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
    queryKey: ['hr', 'payroll', 'filingPack', 'summary', orgSlug, month, activeEntityId],
    queryFn: () =>
      api.hr.payroll.filingPack.summary({
        month,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
      }),
    enabled: summaryOverride === undefined && errorOverride === undefined && monthValid,
    retry: false,
  });

  const exportMut = useMutation({
    onMutate: () => setDownloadNotice(null),
    mutationFn: async (vars: { orgSlug: string; month: string; legalEntityId: string }) => {
      const res = await api.hr.payroll.filingPack.export({
        month: vars.month,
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
      setDownloadNotice(msg);
      toast(msg);
    },
    onError: (err, vars) => {
      if (vars.orgSlug === orgSlugRef.current) toast(errorMessage(err), 'error');
    },
  });

  const resetExportRef = useRef(() => {});
  resetExportRef.current = () => {
    exportMut.reset();
  };

  useEffect(() => {
    setDownloadNotice(null);
    resetExportRef.current();
  }, [orgSlug, month, activeEntityId]);

  const entities = entitiesOverride ?? entitiesQuery.data ?? [];
  const summary = summaryOverride ?? summaryQuery.data;
  const activeError = errorOverride ?? exportMut.error ?? summaryQuery.error;

  const canDownload = monthValid && (summary ? summary.ready : !summaryQuery.isLoading && !activeError);

  const pitBadgeVariant = !summary
    ? 'secondary'
    : !summary.glAvailable
      ? 'outline'
      : summary.pitMatchesGl
        ? 'success'
        : 'warning';

  const pitBadgeText = !summary
    ? t('pitTieOutNoGl')
    : !summary.glAvailable
      ? t('pitTieOutNoGl')
      : summary.pitMatchesGl
        ? t('pitTieOutMatch')
        : t('pitTieOutMismatch');

  return (
    <Card className="mb-6 block min-w-0 p-4 print:hidden" data-testid="hr-filing-pack-card" aria-label={t('title')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {summary && (
          <Badge variant="outline" className="tabular-nums">
            {summary.regime.toUpperCase()}
          </Badge>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hr-filing-pack-month">{t('monthLabel')}</Label>
          <Input
            id="hr-filing-pack-month"
            type="month"
            className={PHONE_INPUT_TARGET}
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            data-testid="hr-filing-pack-month"
          />
        </div>
        {entities.length > 1 && (
          <div className="min-w-0 max-w-full space-y-1">
            <Label htmlFor="hr-filing-pack-entity">{t('legalEntityLabel')}</Label>
            <NativeSelect
              id="hr-filing-pack-entity"
              className={PHONE_SELECT_TARGET}
              value={activeEntityId}
              onChange={(e) => setLegalEntityId(e.target.value)}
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
          className="min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal"
          loading={exportMut.isPending}
          disabled={!canDownload}
          onClick={() => exportMut.mutate({ orgSlug, month, legalEntityId: activeEntityId })}
          data-testid="hr-filing-pack-download-btn"
        >
          {t('downloadBtn')}
        </Button>
      </div>

      {summaryQuery.isLoading && !summary && (
        <div className="mt-4">
          <HrHubSkeleton
            columns={7}
            rows={2}
            hasReadinessBanner
            hasStatStrip
            hasToolbar={false}
            testId="hr-filing-pack-skeleton"
          />
        </div>
      )}

      {summary && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={summary.approvedMonth ? 'success' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-filing-pack-d02-badge"
            >
              {t('d02Badge', {
                employees: String(summary.d02EmployeeCount),
                changes: String(summary.d02ChangeCount),
              })}
            </Badge>
            <Badge
              variant={summary.kkQuarterMonths.length > 0 ? 'brand' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-filing-pack-kk-badge"
            >
              {t('kkBadge', {
                quarter: summary.quarter,
                months: String(summary.kkQuarterMonths.length),
              })}
            </Badge>
            <Badge variant={pitBadgeVariant} className="tabular-nums" data-testid="hr-filing-pack-pit-tieout">
              {pitBadgeText}
            </Badge>
          </div>

          <dl className="grid grid-cols-1 gap-3 rounded-md bg-muted/30 p-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">{t('kkPitLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.kkPitWithheldTotal, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('gl3335Label')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.glQuarter3335Credit, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('glMonth3335Label')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.gl3335Credit, 'VND')}</dd>
            </div>
          </dl>

          {!summary.approvedMonth && (
            <p className="text-sm text-muted-foreground">{t('notApprovedHint', { month: summary.month })}</p>
          )}

          {summary.glTieOut.length > 0 && summary.approvedMonth && (
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t('glTieOutTitle', { month: summary.month })}
              </h3>
              <DataTable
                scrollFade
                stickyFirstCol
                head={[
                  t('cols.account'),
                  t('cols.label'),
                  t('cols.expected'),
                  t('cols.glCredit'),
                  t('cols.glDebit'),
                  t('cols.variance'),
                  t('cols.status'),
                ]}
                numeric={[2, 3, 4, 5]}
              >
                {summary.glTieOut.map((row) => (
                  <TableRow key={row.accountCode}>
                    <TableCell className="font-mono text-xs">{row.accountCode}</TableCell>
                    <TableCell>{row.accountLabel}</TableCell>
                    <TableCell className={NUM}>{f.money(row.expectedAccrued, 'VND')}</TableCell>
                    <TableCell className={NUM}>{f.money(row.glCredit, 'VND')}</TableCell>
                    <TableCell className={NUM}>{f.money(row.glDebit, 'VND')}</TableCell>
                    <TableCell className={NUM}>{f.money(row.variance, 'VND')}</TableCell>
                    <TableCell>
                      {!summary.glAvailable
                        ? t('statusNoGl')
                        : row.matched
                          ? t('statusMatched')
                          : t('statusMismatch')}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          )}
        </div>
      )}

      <Alert className="mt-3" data-testid="hr-filing-pack-notice">
        {t('notSent')}
      </Alert>

      {downloadNotice && (
        <div className="mt-3">
          <Notice>{downloadNotice}</Notice>
        </div>
      )}

      {activeError && (
        <div className="mt-3" data-testid="hr-filing-pack-error">
          <ErrorText>{errorMessage(activeError)}</ErrorText>
        </div>
      )}
    </Card>
  );
}
