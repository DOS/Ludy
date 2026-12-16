// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-2, #8609): 1-Click BHXH Dossier Pack Card inside /hr/declarations.
// Displays 338x GL tie-out, D02-LT movement count, TK1-TS readiness, and C12 discrepancy summary,
// and exports the audited 4-sheet .xlsx workbook without unsealing CCCD/MST/BHXH tokens.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type HrBhxhPackSummary } from '@ludy/kernel-contract';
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
const PHONE_BTN_TARGET = 'min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal';
const NUM = 'text-right tabular-nums';

export interface HrBhxhFundPackCardProps {
  orgSlug: string;
  summaryOverride?: HrBhxhPackSummary | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  selectedEntityOverride?: string | undefined;
}

export function HrBhxhFundPackCard({
  orgSlug,
  summaryOverride,
  errorOverride,
  entitiesOverride,
  selectedEntityOverride,
}: HrBhxhFundPackCardProps) {
  const t = useTranslations('hrDeclarations.bhxhPack');
  const f = useFormat();
  const api = orgSlug ? clientForOrg(orgSlug) : client;

  const [month, setMonth] = useState(() => summaryOverride?.month ?? vietnamToday().slice(0, 7));
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [actionNotice, setActionNotice] = useState<string | null>(null);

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
    queryKey: ['hr', 'payroll', 'bhxhPack', 'summary', orgSlug, month, activeEntityId],
    queryFn: () =>
      api.hr.payroll.bhxhPack.summary({
        month,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
      }),
    enabled: summaryOverride === undefined && errorOverride === undefined && monthValid,
    retry: false,
  });

  const exportMut = useMutation({
    onMutate: () => setActionNotice(null),
    mutationFn: async (vars: { orgSlug: string; month: string; legalEntityId: string }) => {
      const res = await api.hr.payroll.bhxhPack.export({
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
      setActionNotice(msg);
      toast(msg);
    },
    onError: (err, vars) => {
      if (vars.orgSlug === orgSlugRef.current) toast(errorMessage(err), 'error');
    },
  });

  const scopeKey = `${orgSlug}:${month}:${activeEntityId}`;
  const lastResetScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (lastResetScopeRef.current === scopeKey) return;
    lastResetScopeRef.current = scopeKey;
    setActionNotice(null);
    exportMut.reset();
  }, [scopeKey, exportMut]);

  const entities = entitiesOverride ?? entitiesQuery.data ?? [];
  const summary = summaryOverride ?? summaryQuery.data;
  const exportErrorForScope =
    exportMut.variables &&
    `${exportMut.variables.orgSlug}:${exportMut.variables.month}:${exportMut.variables.legalEntityId}` === scopeKey
      ? exportMut.error
      : null;
  const activeError = errorOverride ?? exportErrorForScope ?? summaryQuery.error;

  const canDownload = monthValid && (summary ? summary.ready : !summaryQuery.isLoading && !activeError);

  const glBadgeVariant = !summary
    ? 'secondary'
    : !summary.glAvailable
      ? 'outline'
      : summary.glAllMatched
        ? 'success'
        : 'warning';

  const glBadgeText = !summary
    ? t('glTieOutNoGl')
    : !summary.glAvailable
      ? t('glTieOutNoGl')
      : summary.glAllMatched
        ? t('glTieOutMatch')
        : t('glTieOutMismatch');

  const c12BadgeVariant = !summary || !summary.c12Imported
    ? 'secondary'
    : summary.c12DiffCount === 0
      ? 'success'
      : 'warning';

  const c12BadgeText = !summary || !summary.c12Imported
    ? t('c12BadgeMissing')
    : summary.c12DiffCount === 0
      ? t('c12BadgeMatched', { matched: String(summary.c12MatchedCount) })
      : t('c12BadgeDiffs', { diffs: String(summary.c12DiffCount) });

  return (
    <Card
      className="mt-6 mb-6 block min-w-0 p-4 print:hidden"
      data-testid="hr-bhxh-pack-card"
      aria-label={t('title')}
    >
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
          <Label htmlFor="hr-bhxh-pack-month">{t('monthLabel')}</Label>
          <Input
            id="hr-bhxh-pack-month"
            type="month"
            className={PHONE_INPUT_TARGET}
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            data-testid="hr-bhxh-pack-month"
          />
        </div>
        {entities.length > 1 && (
          <div className="min-w-0 max-w-full space-y-1">
            <Label htmlFor="hr-bhxh-pack-entity">{t('legalEntityLabel')}</Label>
            <NativeSelect
              id="hr-bhxh-pack-entity"
              className={PHONE_SELECT_TARGET}
              value={activeEntityId}
              onChange={(e) => setLegalEntityId(e.target.value)}
              data-testid="hr-bhxh-pack-entity"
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
          onClick={() => exportMut.mutate({ orgSlug, month, legalEntityId: activeEntityId })}
          data-testid="hr-bhxh-pack-download-btn"
        >
          {t('downloadBtn')}
        </Button>
      </div>

      {summaryQuery.isLoading && !summary && (
        <div className="mt-4">
          <HrHubSkeleton
            columns={7}
            rows={4}
            hasReadinessBanner
            hasStatStrip
            hasToolbar={false}
            testId="hr-bhxh-pack-skeleton"
          />
        </div>
      )}

      {summary && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={summary.ready ? 'success' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-bhxh-pack-d02-badge"
            >
              {t('d02Badge', {
                employees: String(summary.d02EmployeeCount),
                movements: String(summary.d02MovementCount),
              })}
            </Badge>
            <Badge
              variant={summary.tk1tsMissingCount > 0 ? 'warning' : summary.tk1tsTotalCount > 0 ? 'success' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-bhxh-pack-tk1ts-badge"
            >
              {t('tk1tsBadge', {
                ready: String(summary.tk1tsReadyCount),
                missing: String(summary.tk1tsMissingCount),
              })}
            </Badge>
            <Badge variant={glBadgeVariant} className="tabular-nums" data-testid="hr-bhxh-pack-gl-badge">
              {glBadgeText}
            </Badge>
            <Badge variant={c12BadgeVariant} className="tabular-nums" data-testid="hr-bhxh-pack-c12-badge">
              {c12BadgeText}
            </Badge>
          </div>

          <dl className="grid grid-cols-1 gap-3 rounded-md bg-muted/30 p-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">{t('social3383Label')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.expectedSocialTotal, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('health3384Label')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.expectedHealthTotal, 'VND')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t('unempLabel', { code: summary.regime === 'tt99' ? '3386' : '3385' })}
              </dt>
              <dd className="font-medium tabular-nums text-foreground">
                {f.money(summary.expectedUnemploymentTotal, 'VND')}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('union3382Label')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.money(summary.expectedUnionTotal, 'VND')}</dd>
            </div>
          </dl>

          {summary.c12Imported && (
            <dl className="grid grid-cols-1 gap-3 rounded-md bg-muted/30 p-3 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">{t('c12WageLabel')}</dt>
                <dd className="font-medium tabular-nums text-foreground">{f.money(summary.c12TotalWage, 'VND')}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('ludyWageLabel')}</dt>
                <dd className="font-medium tabular-nums text-foreground">{f.money(summary.ludyC12TotalWage, 'VND')}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('c12WageDiffLabel')}</dt>
                <dd className="font-medium tabular-nums text-foreground">{f.money(summary.c12WageDiff, 'VND')}</dd>
              </div>
            </dl>
          )}

          {!summary.ready && (
            <p className="text-sm text-muted-foreground">{t('notReadyHint', { month: summary.month })}</p>
          )}

          {summary.fundRows.length > 0 && summary.ready && (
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
                  t('cols.employee'),
                  t('cols.employer'),
                  t('cols.expected'),
                  t('cols.glCredit'),
                  t('cols.variance'),
                  t('cols.status'),
                ]}
                numeric={[2, 3, 4, 5, 6]}
              >
                {summary.fundRows.map((row) => (
                  <TableRow key={row.accountCode}>
                    <TableCell className="font-mono text-xs">{row.accountCode}</TableCell>
                    <TableCell>{row.accountLabel}</TableCell>
                    <TableCell className={NUM}>{f.money(row.employeeAmount, 'VND')}</TableCell>
                    <TableCell className={NUM}>{f.money(row.employerAmount, 'VND')}</TableCell>
                    <TableCell className={NUM}>{f.money(row.expectedTotal, 'VND')}</TableCell>
                    <TableCell className={NUM}>{f.money(row.glCredit, 'VND')}</TableCell>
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

      <Alert className="mt-3" data-testid="hr-bhxh-pack-notice">
        {t('notSent')}
      </Alert>

      {actionNotice && (
        <div className="mt-3" data-testid="hr-bhxh-pack-action-notice">
          <Notice>{actionNotice}</Notice>
        </div>
      )}

      {activeError && (
        <div className="mt-3" data-testid="hr-bhxh-pack-error">
          <ErrorText>{errorMessage(activeError)}</ErrorText>
        </div>
      )}
    </Card>
  );
}
