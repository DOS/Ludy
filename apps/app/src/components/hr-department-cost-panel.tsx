// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 14C (S14-3, #6973): Department personnel cost summary panel and formula-safe Excel export.
// Aggregates locked payroll runs (or optional draft runs) and approved business trip expenses
// by department and TT133/TT99 cost function with zero individual salary PII and 0d AI cost.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  departmentCostMonthIndex,
  HR_DEPARTMENT_COST_MAX_MONTHS,
  vietnamToday,
  type HrDepartmentCostResult,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right tabular-nums';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PHONE_TARGET = 'max-md:min-h-11';
const PHONE_SELECT = 'max-md:[&_select]:min-h-11';

function isForbiddenQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return err.status === 403 || err.code === 'FORBIDDEN' || err.data?.code === 'FORBIDDEN';
}

function downloadBase64Xlsx(filename: string, mimeType: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function validateDepartmentCostRange(fromMonth: string, toMonth: string): 'invalid_format' | 'invalid_order' | 'max_span' | null {
  if (!MONTH_RE.test(fromMonth) || !MONTH_RE.test(toMonth)) return 'invalid_format';
  const fromIdx = departmentCostMonthIndex(fromMonth);
  const toIdx = departmentCostMonthIndex(toMonth);
  if (fromIdx > toIdx) return 'invalid_order';
  if (toIdx - fromIdx + 1 > HR_DEPARTMENT_COST_MAX_MONTHS) return 'max_span';
  return null;
}

export function HrDepartmentCostPanel({
  summaryOverride,
  errorOverride,
  entitiesOverride,
  selectedEntityOverride,
}: {
  summaryOverride?: HrDepartmentCostResult | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  selectedEntityOverride?: string | undefined;
}) {
  const t = useTranslations('hrPayroll.departmentCost');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const defaultMonth = summaryOverride?.fromMonth ?? vietnamToday().slice(0, 7);
  const [fromMonth, setFromMonth] = useState(defaultMonth);
  const [toMonth, setToMonth] = useState(summaryOverride?.toMonth ?? defaultMonth);
  const [includeDraftRuns, setIncludeDraftRuns] = useState(summaryOverride?.includeDraftRuns ?? false);
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const rangeError = validateDepartmentCostRange(fromMonth, toMonth);

  const entitiesQuery = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    enabled: summaryOverride === undefined && entitiesOverride === undefined,
    ...ONCE,
  });

  const activeLegalEntityId = selectedEntityOverride ?? legalEntityId;

  const summaryQuery = useQuery({
    ...orpc.hr.payroll.departmentCostSummary.queryOptions({
      input: {
        fromMonth,
        toMonth,
        includeDraftRuns,
        lang: locale,
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
      },
    }),
    enabled: summaryOverride === undefined && errorOverride === undefined && rangeError === null,
    ...ONCE,
  });

  const entities = entitiesOverride ?? entitiesQuery.data ?? [];
  const data = summaryOverride ?? summaryQuery.data;
  const queryError = errorOverride ?? summaryQuery.error;

  const exportXlsx = useMutation({
    onMutate: () => setExportNotice(null),
    mutationFn: async () => {
      const targetEntity = activeLegalEntityId || data?.legalEntityId;
      const res = await client.hr.payroll.departmentCostExport({
        fromMonth: data?.fromMonth ?? fromMonth,
        toMonth: data?.toMonth ?? toMonth,
        includeDraftRuns: data?.includeDraftRuns ?? includeDraftRuns,
        lang: locale,
        ...(targetEntity ? { legalEntityId: targetEntity } : {}),
      });
      downloadBase64Xlsx(res.filename, res.mimeType, res.base64);
      return res;
    },
    onSuccess: (res) => setExportNotice(res.filename),
  });

  if (
    summaryOverride === undefined &&
    queryError &&
    isForbiddenQueryError(queryError) &&
    !activeLegalEntityId &&
    entities.length <= 1
  ) {
    return null;
  }

  const selectedEntity = activeLegalEntityId || data?.legalEntityId || '';
  const totalEmployerInsAndUnion = data
    ? new Decimal(data.totals.employerSocialInsurance).plus(data.totals.employerUnionFee).toFixed()
    : '0';

  return (
    <section className="mb-6 min-w-0 space-y-4" aria-label={t('title')} data-testid="hr-department-cost-panel">
      <Card className="block min-w-0 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              <Badge variant="outline">{t('zeroAiBadge')}</Badge>
              {data && (
                <Badge variant="secondary" data-testid="hr-dept-cost-period-badge">
                  {data.fromMonth === data.toMonth ? data.fromMonth : `${data.fromMonth} - ${data.toMonth}`}
                </Badge>
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={exportXlsx.isPending}
            disabled={!data || rangeError !== null || exportXlsx.isPending}
            onClick={() => exportXlsx.mutate()}
            data-testid="hr-dept-cost-export-btn"
          >
            {exportXlsx.isPending ? t('exportingXlsx') : t('exportXlsx')}
          </Button>
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-3">
          {entities.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="hr-dept-cost-entity" className="text-xs text-muted-foreground">
                {t('legalEntityLabel')}
              </Label>
              <NativeSelect
                id="hr-dept-cost-entity"
                className={PHONE_SELECT}
                value={selectedEntity}
                onChange={(e) => {
                  setLegalEntityId(e.target.value);
                  setExportNotice(null);
                }}
                data-testid="hr-dept-cost-entity-select"
              >
                {!selectedEntity && <NativeSelectOption value="">{t('selectLegalEntity')}</NativeSelectOption>}
                {entities.map((ent) => (
                  <NativeSelectOption key={ent.id} value={ent.id}>
                    {ent.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="hr-dept-cost-from" className="text-xs text-muted-foreground">
              {t('fromMonthLabel')}
            </Label>
            <Input
              id="hr-dept-cost-from"
              type="month"
              className={`w-40 ${PHONE_TARGET}`}
              value={fromMonth}
              onChange={(e) => {
                setFromMonth(e.target.value);
                setExportNotice(null);
              }}
              data-testid="hr-dept-cost-from"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="hr-dept-cost-to" className="text-xs text-muted-foreground">
              {t('toMonthLabel')}
            </Label>
            <Input
              id="hr-dept-cost-to"
              type="month"
              className={`w-40 ${PHONE_TARGET}`}
              value={toMonth}
              onChange={(e) => {
                setToMonth(e.target.value);
                setExportNotice(null);
              }}
              data-testid="hr-dept-cost-to"
            />
          </div>

          <label
            className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
            data-testid="hr-dept-cost-draft-toggle-label"
          >
            <Checkbox
              checked={includeDraftRuns}
              onCheckedChange={(checked) => {
                setIncludeDraftRuns(Boolean(checked));
                setExportNotice(null);
              }}
              data-testid="hr-dept-cost-include-drafts"
            />
            <span>{t('includeDraftRunsLabel')}</span>
          </label>
        </div>

        {rangeError && (
          <div className="mt-3" role="alert" data-testid="hr-dept-cost-range-error">
            <ErrorText>
              {rangeError === 'invalid_order'
                ? t('errorRangeOrder')
                : rangeError === 'max_span'
                  ? t('errorMaxSpan', { max: String(HR_DEPARTMENT_COST_MAX_MONTHS) })
                  : t('errorRangeFormat')}
            </ErrorText>
          </div>
        )}

        {exportXlsx.error && (
          <div className="mt-3" role="alert" data-testid="hr-dept-cost-export-error">
            <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>
          </div>
        )}
        {exportNotice && (
          <div className="mt-3 print:hidden" data-testid="hr-dept-cost-export-notice">
            <Notice>{t('exportDownloaded', { filename: exportNotice })}</Notice>
          </div>
        )}

        {summaryOverride === undefined && errorOverride === undefined && rangeError === null && summaryQuery.isPending ? (
          <div className="mt-4">
            <TableSkeleton columns={6} rows={3} />
          </div>
        ) : queryError ? (
          <div className="mt-4" role="alert" data-testid="hr-dept-cost-error">
            <ErrorText>{errorMessage(queryError)}</ErrorText>
          </div>
        ) : !data ? null : (
          <div className="mt-4 space-y-5">
            {(data.warnings.length > 0 || data.draftRunIncludedCount > 0) && (
              <div
                role="status"
                className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
                data-testid="hr-dept-cost-warnings"
              >
                <p className="font-medium text-warning">{t('warningHeading')}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {data.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* KPI Strip */}
            <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="hr-dept-cost-kpis">
              <Card className="min-w-0 p-3" data-testid="hr-dept-cost-kpi-total">
                <p className="text-xs text-muted-foreground">{t('kpiTotalPersonnelCost')}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {f.money(data.totals.totalPersonnelCost, 'VND')}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('kpiRunsMeta', {
                    runs: String(data.payrollRunCount),
                    depts: String(data.departments.length),
                  })}
                </p>
              </Card>

              <Card className="min-w-0 p-3" data-testid="hr-dept-cost-kpi-gross">
                <p className="text-xs text-muted-foreground">{t('kpiGrossPay')}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {f.money(data.totals.grossPay, 'VND')}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('kpiEmployeesMeta', {
                    employees: String(data.totals.employeeCount),
                    lines: String(data.totals.runLineCount),
                  })}
                </p>
              </Card>

              <Card className="min-w-0 p-3" data-testid="hr-dept-cost-kpi-employer-ins">
                <p className="text-xs text-muted-foreground">{t('kpiEmployerInsUnion')}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {f.money(totalEmployerInsAndUnion, 'VND')}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('kpiEmployerInsMeta', {
                    ins: f.money(data.totals.employerSocialInsurance, 'VND'),
                    union: f.money(data.totals.employerUnionFee, 'VND'),
                  })}
                </p>
              </Card>

              <Card className="min-w-0 p-3" data-testid="hr-dept-cost-kpi-trips">
                <p className="text-xs text-muted-foreground">{t('kpiTripExpenses')}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {f.money(data.totals.approvedTripExpenses, 'VND')}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">{t('kpiTripExpensesHint')}</p>
              </Card>
            </div>

            {data.departments.length === 0 ? (
              <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
            ) : (
              <>
                {/* Department Breakdown Table */}
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('deptTableTitle')}</h3>
                  <div data-testid="hr-dept-cost-table">
                    <DataTable
                      head={[
                        t('colDepartment'),
                        t('colEmployees'),
                        t('colBasePay'),
                        t('colAllowances'),
                        t('colOvertime'),
                        t('colBonuses'),
                        t('colOtherGross'),
                        t('colGross'),
                        t('colEmployerIns'),
                        t('colEmployerUnion'),
                        t('colEmployerCost'),
                        t('colTripExpenses'),
                        t('colTotalCost'),
                      ]}
                      numeric={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]}
                      stickyFirstCol
                      stacked
                      foot={
                        <TableRow data-testid="hr-dept-cost-totals-row">
                          <TableCell className="font-semibold">{t('totalRowLabel')}</TableCell>
                          <TableCell data-label={t('colEmployees')} className={`${NUM} font-semibold`}>
                            {data.totals.employeeCount}
                          </TableCell>
                          <TableCell data-label={t('colBasePay')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.baseAndWorkPay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colAllowances')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.allowances, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colOvertime')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.overtimePay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colBonuses')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.bonusesAndCommissions, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colOtherGross')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.otherGrossPay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colGross')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.grossPay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colEmployerIns')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.employerSocialInsurance, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colEmployerUnion')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.employerUnionFee, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colEmployerCost')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.employerCost, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colTripExpenses')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.approvedTripExpenses, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colTotalCost')} className={`${NUM} font-semibold`}>
                            {f.money(data.totals.totalPersonnelCost, 'VND')}
                          </TableCell>
                        </TableRow>
                      }
                    >
                      {data.departments.map((d) => (
                        <TableRow key={d.departmentId ?? 'unassigned'} data-testid="hr-dept-cost-row">
                          <TableCell className="font-medium">
                            {d.departmentId === null ? t('unassignedDept') : d.departmentName}
                            {d.departmentCode && (
                              <span className="ml-1.5 text-xs text-muted-foreground">({d.departmentCode})</span>
                            )}
                          </TableCell>
                          <TableCell data-label={t('colEmployees')} className={NUM}>
                            {d.employeeCount}
                          </TableCell>
                          <TableCell data-label={t('colBasePay')} className={NUM}>
                            {f.money(d.baseAndWorkPay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colAllowances')} className={NUM}>
                            {f.money(d.allowances, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colOvertime')} className={NUM}>
                            {f.money(d.overtimePay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colBonuses')} className={NUM}>
                            {f.money(d.bonusesAndCommissions, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colOtherGross')} className={NUM}>
                            {f.money(d.otherGrossPay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colGross')} className={NUM}>
                            {f.money(d.grossPay, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colEmployerIns')} className={NUM}>
                            {f.money(d.employerSocialInsurance, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colEmployerUnion')} className={NUM}>
                            {f.money(d.employerUnionFee, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colEmployerCost')} className={NUM}>
                            {f.money(d.employerCost, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colTripExpenses')} className={NUM}>
                            {f.money(d.approvedTripExpenses, 'VND')}
                          </TableCell>
                          <TableCell data-label={t('colTotalCost')} className={`${NUM} font-medium`}>
                            {f.money(d.totalPersonnelCost, 'VND')}
                          </TableCell>
                        </TableRow>
                      ))}
                    </DataTable>
                  </div>
                </div>

                {/* TT133 / TT99 Cost-Function Allocation Table */}
                {data.accountAllocations.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{t('fnTableTitle')}</h3>
                      <p className="text-xs text-muted-foreground">{t('fnTableSubtitle')}</p>
                    </div>
                    <div data-testid="hr-dept-cost-fn-table">
                      <DataTable
                        head={[
                          t('colFunction'),
                          t('colAccountCode'),
                          t('colGross'),
                          t('colFnInsUnion'),
                          t('colEmployerCost'),
                        ]}
                        numeric={[2, 3, 4]}
                        stacked
                        foot={
                          <TableRow data-testid="hr-dept-cost-fn-totals-row">
                            <TableCell className="font-semibold">{t('fnTotalLabel')}</TableCell>
                            <TableCell className="text-muted-foreground">-</TableCell>
                            <TableCell data-label={t('colGross')} className={`${NUM} font-semibold`}>
                              {f.money(data.totals.grossPay, 'VND')}
                            </TableCell>
                            <TableCell data-label={t('colFnInsUnion')} className={`${NUM} font-semibold`}>
                              {f.money(totalEmployerInsAndUnion, 'VND')}
                            </TableCell>
                            <TableCell data-label={t('colEmployerCost')} className={`${NUM} font-semibold`}>
                              {f.money(data.totals.employerCost, 'VND')}
                            </TableCell>
                          </TableRow>
                        }
                      >
                        {data.accountAllocations.map((fnRow) => (
                          <TableRow key={fnRow.payFunction} data-testid="hr-dept-cost-fn-row">
                            <TableCell className="font-medium">
                              {t(`payFunctions.${fnRow.payFunction}`)}
                            </TableCell>
                            <TableCell data-label={t('colAccountCode')} className="font-mono text-xs">
                              {fnRow.accountCode}
                            </TableCell>
                            <TableCell data-label={t('colGross')} className={NUM}>
                              {f.money(fnRow.grossPay, 'VND')}
                            </TableCell>
                            <TableCell data-label={t('colFnInsUnion')} className={NUM}>
                              {f.money(fnRow.employerInsuranceAndUnion, 'VND')}
                            </TableCell>
                            <TableCell data-label={t('colEmployerCost')} className={`${NUM} font-medium`}>
                              {f.money(fnRow.totalPersonnelCost, 'VND')}
                            </TableCell>
                          </TableRow>
                        ))}
                      </DataTable>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </Card>
    </section>
  );
}
