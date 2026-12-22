// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A (S39A-3, #10361, docs/plan/payroll.md section 38):
// Actual multi-branch payroll cost & cross-branch floater allocation panel with 1-click formula-safe XLSX export.
// Strictly owner/admin only, completely hidden when the org has 0 configured branches (`hasBranches === false`).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrBranchPayrollCostResult,
  type HrBranchPayrollCostRow,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText, MoneyText, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const REFRESH_ON_MOUNT = {
  staleTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PHONE_SELECT = 'max-md:[&_select]:min-h-11';
const PHONE_INPUT = 'max-md:min-h-11';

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

export function formatSignedVndDelta(
  formatMoney: (value: string, currency?: string) => string,
  value: string,
  currency?: string,
): string {
  const d = money(value);
  if (d.isZero()) return formatMoney('0', currency);
  const formatted = formatMoney(value, currency);
  return d.greaterThan(0) ? `+${formatted}` : formatted;
}

export function formatMomPctBadge(deltaPct: string | null): string | null {
  if (deltaPct === null || deltaPct.trim() === '') return null;
  const d = money(deltaPct);
  if (d.isZero()) return '0%';
  return d.greaterThan(0) ? `+${deltaPct}%` : `${deltaPct}%`;
}

function momBadgeVariant(deltaVnd: string | null, deltaPct: string | null): 'warning' | 'success' | 'secondary' {
  if (deltaVnd === null) return 'secondary';
  const vnd = money(deltaVnd);
  if (vnd.isZero()) return 'secondary';
  if (deltaPct !== null && money(deltaPct).greaterThanOrEqualTo(15)) return 'warning';
  return vnd.greaterThan(0) ? 'warning' : 'success';
}

function formatFloaterSummary(
  row: Pick<
    HrBranchPayrollCostRow,
    'floaterHoursLent' | 'floaterCostLentVnd' | 'floaterHoursBorrowed' | 'floaterCostBorrowedVnd'
  >,
  formatMoney: (value: string, currency?: string) => string,
  lentLabel: (hours: string, cost: string) => string,
  borrowedLabel: (hours: string, cost: string) => string,
  noneLabel: string,
  currency?: string,
): string[] {
  const parts: string[] = [];
  if (!money(row.floaterHoursLent).isZero() || !money(row.floaterCostLentVnd).isZero()) {
    parts.push(lentLabel(row.floaterHoursLent, formatMoney(row.floaterCostLentVnd, currency)));
  }
  if (!money(row.floaterHoursBorrowed).isZero() || !money(row.floaterCostBorrowedVnd).isZero()) {
    parts.push(borrowedLabel(row.floaterHoursBorrowed, formatMoney(row.floaterCostBorrowedVnd, currency)));
  }
  if (parts.length === 0) return [noneLabel];
  return parts;
}

export interface HrBranchPayrollCostPanelProps {
  /** Strictly owner/admin only. Panel hides completely when false. */
  isOwnerOrAdmin: boolean;
  /** Optional payroll run ID when mounted inside an opened run sheet. */
  runId?: string | undefined;
  /** Optional initial month (YYYY-MM) when mounted outside a specific run sheet. */
  initialMonth?: string | undefined;
  /** Optional legal entity scope. */
  legalEntityId?: string | undefined;
  /** Optional DOM section id (set to empty string or omit when mounted alongside another instance). */
  sectionId?: string | undefined;
  /** Optional frozen run currency override when embedded inside a specific payroll run sheet. */
  currency?: string | undefined;
  /** Optional overrides for SSR/unit testing. */
  dataOverride?: HrBranchPayrollCostResult | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
}

export function HrBranchPayrollCostPanel({
  isOwnerOrAdmin,
  runId,
  initialMonth,
  legalEntityId: legalEntityIdProp,
  sectionId = 'hr-payroll-branch-cost',
  currency,
  dataOverride,
  errorOverride,
  entitiesOverride,
}: HrBranchPayrollCostPanelProps) {
  const t = useTranslations('hrPayroll.branchCost');
  const f = useFormat();
  const formatRunMoney = (value: string) => f.money(value, currency);
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const [month, setMonth] = useState(
    () => dataOverride?.month ?? initialMonth ?? vietnamToday().slice(0, 7),
  );
  const [selectedEntityId, setSelectedEntityId] = useState(legalEntityIdProp ?? '');
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const activeLegalEntityId = legalEntityIdProp ?? selectedEntityId;
  const monthValid = MONTH_RE.test(month);
  const queryEnabled =
    isOwnerOrAdmin &&
    dataOverride === undefined &&
    errorOverride === undefined &&
    (Boolean(runId) || monthValid);

  const entitiesQ = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    enabled:
      isOwnerOrAdmin &&
      !runId &&
      legalEntityIdProp === undefined &&
      dataOverride === undefined &&
      entitiesOverride === undefined,
    ...ONCE,
  });

  const branchCostQ = useQuery({
    ...orpc.hr.payroll.branchCost.get.queryOptions({
      input: {
        ...(runId ? { runId } : { month }),
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        lang: locale,
      },
    }),
    enabled: queryEnabled,
    ...REFRESH_ON_MOUNT,
  });

  const exportXlsx = useMutation({
    onMutate: () => setExportNotice(null),
    mutationFn: async () => {
      const targetEntity = activeLegalEntityId || data?.legalEntityId;
      const targetRunId = runId ?? data?.runId ?? undefined;
      const res = await client.hr.payroll.branchCost.exportXlsx({
        ...(targetRunId ? { runId: targetRunId } : { month: data?.month ?? month }),
        ...(targetEntity ? { legalEntityId: targetEntity } : {}),
        lang: locale,
      });
      downloadBase64Xlsx(res.filename, res.mimeType, res.base64);
      return res;
    },
    onSuccess: (res) => setExportNotice(res.filename),
  });

  if (!isOwnerOrAdmin) {
    return null;
  }

  const entities = entitiesOverride ?? (Array.isArray(entitiesQ.data) ? entitiesQ.data : []);
  const data = dataOverride ?? branchCostQ.data;
  const queryError = errorOverride ?? branchCostQ.error;
  const resolvedEntityId = activeLegalEntityId || data?.legalEntityId || entities[0]?.id || '';

  // Fail closed on forbidden errors for non-owner/admin callers.
  if (queryError && isForbiddenQueryError(queryError)) {
    return null;
  }

  const canSwitchEntities = !runId && entities.length > 1 && legalEntityIdProp === undefined;

  // Zero-setup single-location cleanliness: completely hidden when org has 0 configured branches
  // and there is no multi-entity switcher to select another legal entity that may have branches.
  if (data && !data.hasBranches && !canSwitchEntities) {
    return null;
  }

  const hasDrift = data ? !money(data.totals.reconciliationDriftVnd).isZero() : false;
  const priorMomPct = data?.priorMonth ? formatMomPctBadge(data.priorMonth.momDeltaPct) : null;
  const hasFloaterActivity = data
    ? !money(data.totals.floaterHoursLent).isZero() || !money(data.totals.floaterHoursBorrowed).isZero()
    : false;

  return (
    <section
      id={sectionId || undefined}
      tabIndex={-1}
      className="mb-6 min-w-0 space-y-4 outline-none print:hidden"
      aria-label={t('title')}
      data-testid="hr-branch-payroll-cost-panel"
    >
      <Card className="block min-w-0 space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              <Badge variant="outline">{t('zeroAiBadge')}</Badge>
              {data && (
                <Badge variant="secondary" data-testid="hr-branch-cost-month-badge">
                  {data.month}
                </Badge>
              )}
              {data && (
                <Badge
                  variant={data.frozen ? 'brand' : 'outline'}
                  data-testid="hr-branch-cost-freeze-badge"
                >
                  {data.frozen ? t('statusFrozen') : t('statusDraft')}
                </Badge>
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            loading={exportXlsx.isPending}
            disabled={!data || !data.hasBranches || data.branches.length === 0 || exportXlsx.isPending}
            onClick={() => exportXlsx.mutate()}
            data-testid="hr-branch-cost-export-btn"
          >
            {exportXlsx.isPending ? t('exportingXlsx') : t('exportXlsx')}
          </Button>
        </div>

        {!runId && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="hr-branch-cost-month" className="text-xs text-muted-foreground">
                {t('monthLabel')}
              </Label>
              <Input
                id="hr-branch-cost-month"
                type="month"
                className={`w-44 ${PHONE_INPUT}`}
                value={month}
                onChange={(e) => {
                  setMonth(e.target.value);
                  setExportNotice(null);
                }}
                data-testid="hr-branch-cost-month-input"
              />
            </div>

            {entities.length > 1 && legalEntityIdProp === undefined && (
              <div className="space-y-1">
                <Label htmlFor="hr-branch-cost-entity" className="text-xs text-muted-foreground">
                  {t('legalEntityLabel')}
                </Label>
                <NativeSelect
                  id="hr-branch-cost-entity"
                  className={PHONE_SELECT}
                  value={resolvedEntityId}
                  onChange={(e) => {
                    setSelectedEntityId(e.target.value);
                    setExportNotice(null);
                  }}
                  data-testid="hr-branch-cost-entity-select"
                >
                  {!resolvedEntityId && <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>}
                  {entities.map((ent) => (
                    <NativeSelectOption key={ent.id} value={ent.id}>
                      {ent.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
          </div>
        )}

        {!runId && !monthValid && <ErrorText>{t('invalidMonth')}</ErrorText>}
        {exportXlsx.error && <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>}
        {exportNotice && (
          <div data-testid="hr-branch-cost-export-notice">
            <Notice>{t('exportedNotice', { filename: exportNotice })}</Notice>
          </div>
        )}

        {queryEnabled && branchCostQ.isPending ? (
          <TableSkeleton columns={7} rows={3} />
        ) : queryError ? (
          <ErrorText>{errorMessage(queryError)}</ErrorText>
        ) : !data ? null : !data.hasBranches ? (
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
        ) : (
          <div className="space-y-4">
            {data.legacySnapshotMissing && (
              <div
                role="status"
                className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
                data-testid="hr-branch-cost-legacy-notice"
              >
                <p className="font-medium text-warning">{t('legacySnapshotTitle')}</p>
                <p className="mt-1 text-muted-foreground">{t('legacySnapshotBody')}</p>
              </div>
            )}

            {data.deterministicChecks.length > 0 && (
              <div
                className="space-y-2 rounded-md border border-border bg-muted/30 p-3"
                data-testid="hr-branch-cost-checks"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-foreground">{t('checksTitle')}</span>
                  <Badge variant="outline">{t('zeroAiBadge')}</Badge>
                </div>
                <ul className="space-y-1.5 text-xs">
                  {data.deterministicChecks.map((check) => (
                    <li
                      key={check.code}
                      className="flex flex-wrap items-center gap-2"
                      data-testid={`hr-branch-cost-check-${check.code}`}
                    >
                      <Badge
                        variant={
                          check.severity === 'critical'
                            ? 'destructive'
                            : check.severity === 'warn'
                              ? 'warning'
                              : 'secondary'
                        }
                      >
                        {t(`checkCode.${check.code}`)}
                      </Badge>
                      <span className="text-foreground">
                        {locale === 'en' ? check.summaryEn : check.summaryVi}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {data.branches.length === 0 ? (
              <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
            ) : (
              <>
                <StatStrip columns={4} data-testid="hr-branch-cost-kpis">
                  <StatCard
                    density="compact"
                    label={t('kpiTotalEmployerCost')}
                    value={<MoneyText>{formatRunMoney(data.totals.employerCostVnd)}</MoneyText>}
                    hint={
                      data.priorMonth
                        ? t('kpiMomDetail', {
                            delta: formatSignedVndDelta(f.money, data.priorMonth.momDeltaVnd),
                            pct: priorMomPct ?? '0%',
                            month: data.priorMonth.month,
                          })
                        : t('kpiNoPriorMonth')
                    }
                  />
                  <StatCard
                    density="compact"
                    label={t('kpiGrossNet')}
                    value={<MoneyText>{formatRunMoney(data.totals.grossVnd)}</MoneyText>}
                    hint={t('kpiNetSub', { amount: formatRunMoney(data.totals.netVnd) })}
                  />
                  <StatCard
                    density="compact"
                    label={t('kpiBonusAndPerDay')}
                    value={<MoneyText>{formatRunMoney(data.totals.attendanceBonusVnd)}</MoneyText>}
                    hint={t('kpiPerDaySub', {
                      amount: formatRunMoney(data.totals.perDayAllowanceVnd),
                    })}
                  />
                  <StatCard
                    density="compact"
                    label={t('kpiFloaterActivity')}
                    value={
                      hasFloaterActivity
                        ? t('kpiFloaterHours', { hours: data.totals.floaterHoursBorrowed })
                        : t('kpiFloaterNone')
                    }
                    hint={
                      hasFloaterActivity
                        ? t('kpiFloaterCost', {
                            amount: formatRunMoney(data.totals.floaterCostBorrowedVnd),
                          })
                        : t('kpiBranchCount', { count: String(data.branches.length) })
                    }
                  />
                </StatStrip>

                {hasDrift && (
                  <p
                    role="status"
                    className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
                    data-testid="hr-branch-cost-drift-warning"
                  >
                    {t('reconciliationDriftWarning', {
                      drift: formatSignedVndDelta(f.money, data.totals.reconciliationDriftVnd),
                    })}
                  </p>
                )}

                <DataTable
                  stickyFirstCol
                  stacked
                  head={[
                    t('colBranch'),
                    t('colHeadcount'),
                    t('colGross'),
                    t('colEmployerStatutory'),
                    t('colOvertime'),
                    t('colAttendanceBonus'),
                    t('colPerDayAllowances'),
                    t('colNet'),
                    t('colEmployerCost'),
                    t('colMomDelta'),
                    t('colFloater'),
                  ]}
                  numeric={[1, 2, 3, 4, 5, 6, 7, 8, 9]}
                  foot={
                    <TableRow data-testid="hr-branch-cost-totals-row">
                      <TableCell className="font-semibold">{t('totalsRow')}</TableCell>
                      <TableCell data-label={t('colHeadcount')} className={`${NUM} font-semibold`}>
                        {f.number(data.totals.employeeCount)}
                      </TableCell>
                      <TableCell data-label={t('colGross')} className={`${NUM} font-semibold`}>
                        <MoneyText>{formatRunMoney(data.totals.grossVnd)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('colEmployerStatutory')} className={`${NUM} font-semibold`}>
                        <div className="space-y-0.5 text-right">
                          <MoneyText>
                            {formatRunMoney(
                              money(data.totals.employerBhxhVnd)
                                .plus(data.totals.employerBhytVnd)
                                .plus(data.totals.employerBhtnVnd)
                                .plus(data.totals.employerUnionVnd)
                                .toFixed(),
                            )}
                          </MoneyText>
                          <p className="text-xs font-normal text-muted-foreground">
                            {t('statutoryBreakdown', {
                              bhxh: formatRunMoney(data.totals.employerBhxhVnd),
                              bhyt: formatRunMoney(data.totals.employerBhytVnd),
                              bhtn: formatRunMoney(data.totals.employerBhtnVnd),
                              union: formatRunMoney(data.totals.employerUnionVnd),
                            })}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell data-label={t('colOvertime')} className={`${NUM} font-semibold`}>
                        <MoneyText>{formatRunMoney(data.totals.overtimeVnd)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('colAttendanceBonus')} className={`${NUM} font-semibold`}>
                        <MoneyText>{formatRunMoney(data.totals.attendanceBonusVnd)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('colPerDayAllowances')} className={`${NUM} font-semibold`}>
                        <MoneyText>{formatRunMoney(data.totals.perDayAllowanceVnd)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('colNet')} className={`${NUM} font-semibold`}>
                        <MoneyText>{formatRunMoney(data.totals.netVnd)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('colEmployerCost')} className={`${NUM} font-semibold`}>
                        <MoneyText>{formatRunMoney(data.totals.employerCostVnd)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('colMomDelta')} className={NUM}>
                        {data.priorMonth ? (
                          <Badge
                            variant={momBadgeVariant(
                              data.priorMonth.momDeltaVnd,
                              data.priorMonth.momDeltaPct,
                            )}
                          >
                            {priorMomPct
                              ? `${formatSignedVndDelta(f.money, data.priorMonth.momDeltaVnd)} (${priorMomPct})`
                              : formatSignedVndDelta(f.money, data.priorMonth.momDeltaVnd)}
                          </Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">-</span>
                        )}
                      </TableCell>
                      <TableCell data-label={t('colFloater')} className="text-xs text-muted-foreground">
                        {hasFloaterActivity
                          ? t('floaterTotalsSummary', {
                              lentHours: data.totals.floaterHoursLent,
                              borrowedHours: data.totals.floaterHoursBorrowed,
                            })
                          : t('floaterNone')}
                      </TableCell>
                    </TableRow>
                  }
                >
                  {data.branches.map((row) => {
                    const rowKey = row.workLocationId ?? `unassigned-${row.workLocationName}`;
                    const employerStatutoryTotal = money(row.employerBhxhVnd)
                      .plus(row.employerBhytVnd)
                      .plus(row.employerBhtnVnd)
                      .plus(row.employerUnionVnd)
                      .toFixed();
                    const rowMomPct = formatMomPctBadge(row.momDeltaPct);
                    const floaterLines = formatFloaterSummary(
                      row,
                      f.money,
                      (hours, cost) => t('floaterLentCell', { hours, cost }),
                      (hours, cost) => t('floaterBorrowedCell', { hours, cost }),
                      t('floaterNone'),
                    );

                    return (
                      <TableRow key={rowKey} data-testid="hr-branch-cost-row">
                        <TableCell>
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-foreground">{row.workLocationName}</span>
                              {row.workLocationCode && (
                                <Badge variant="outline">{row.workLocationCode}</Badge>
                              )}
                            </div>
                            <Badge variant="secondary">
                              {t(`allocationMethod.${row.allocationMethod}`)}
                            </Badge>
                          </div>
                        </TableCell>
                        <TableCell data-label={t('colHeadcount')} className={NUM}>
                          {f.number(row.employeeCount)}
                        </TableCell>
                        <TableCell data-label={t('colGross')} className={NUM}>
                          <MoneyText>{formatRunMoney(row.grossVnd)}</MoneyText>
                        </TableCell>
                        <TableCell data-label={t('colEmployerStatutory')} className={NUM}>
                          <div className="space-y-0.5 text-right">
                            <MoneyText>{formatRunMoney(employerStatutoryTotal)}</MoneyText>
                            <p className="text-xs text-muted-foreground">
                              {t('statutoryBreakdown', {
                                bhxh: formatRunMoney(row.employerBhxhVnd),
                                bhyt: formatRunMoney(row.employerBhytVnd),
                                bhtn: formatRunMoney(row.employerBhtnVnd),
                                union: formatRunMoney(row.employerUnionVnd),
                              })}
                            </p>
                          </div>
                        </TableCell>
                        <TableCell data-label={t('colOvertime')} className={NUM}>
                          <MoneyText>{formatRunMoney(row.overtimeVnd)}</MoneyText>
                        </TableCell>
                        <TableCell data-label={t('colAttendanceBonus')} className={NUM}>
                          <MoneyText>{formatRunMoney(row.attendanceBonusVnd)}</MoneyText>
                        </TableCell>
                        <TableCell data-label={t('colPerDayAllowances')} className={NUM}>
                          <MoneyText>{formatRunMoney(row.perDayAllowanceVnd)}</MoneyText>
                        </TableCell>
                        <TableCell data-label={t('colNet')} className={NUM}>
                          <MoneyText>{formatRunMoney(row.netVnd)}</MoneyText>
                        </TableCell>
                        <TableCell data-label={t('colEmployerCost')} className={`${NUM} font-medium`}>
                          <MoneyText>{formatRunMoney(row.employerCostVnd)}</MoneyText>
                        </TableCell>
                        <TableCell data-label={t('colMomDelta')} className={NUM}>
                          {row.momDeltaVnd !== null ? (
                            <Badge
                              variant={momBadgeVariant(row.momDeltaVnd, row.momDeltaPct)}
                              data-testid="hr-branch-cost-mom-badge"
                            >
                              {rowMomPct
                                ? `${formatSignedVndDelta(f.money, row.momDeltaVnd)} (${rowMomPct})`
                                : formatSignedVndDelta(f.money, row.momDeltaVnd)}
                            </Badge>
                          ) : (
                            <span className="text-xs text-muted-foreground">-</span>
                          )}
                        </TableCell>
                        <TableCell data-label={t('colFloater')} className="text-xs">
                          <div className="space-y-0.5">
                            {floaterLines.map((line, idx) => (
                              <p key={idx} className="text-muted-foreground">
                                {line}
                              </p>
                            ))}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </DataTable>

                {data.floaterTransfers.length > 0 && (
                  <div className="space-y-2 pt-2" data-testid="hr-branch-floater-transfers">
                    <div>
                      <h3 className="text-sm font-semibold text-foreground">{t('floaterTitle')}</h3>
                      <p className="text-xs text-muted-foreground">{t('floaterSubtitle')}</p>
                    </div>
                    <DataTable
                      stacked
                      head={[
                        t('floaterColFrom'),
                        t('floaterColTo'),
                        t('floaterColEmployees'),
                        t('floaterColHours'),
                        t('floaterColCost'),
                      ]}
                      numeric={[2, 3, 4]}
                    >
                      {data.floaterTransfers.map((tr, idx) => (
                        <TableRow
                          key={`${tr.fromWorkLocationId ?? 'none'}-${tr.toWorkLocationId ?? 'none'}-${idx}`}
                          data-testid="hr-branch-floater-transfer-row"
                        >
                          <TableCell>
                            <span className="font-medium text-foreground">{tr.fromWorkLocationName}</span>
                            {tr.fromWorkLocationCode && (
                              <Badge variant="outline" className="ml-1.5">
                                {tr.fromWorkLocationCode}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            <span className="font-medium text-foreground">{tr.toWorkLocationName}</span>
                            {tr.toWorkLocationCode && (
                              <Badge variant="outline" className="ml-1.5">
                                {tr.toWorkLocationCode}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell data-label={t('floaterColEmployees')} className={NUM}>
                            {f.number(tr.floaterEmployeeCount)}
                          </TableCell>
                          <TableCell data-label={t('floaterColHours')} className={NUM}>
                            {tr.hours}
                          </TableCell>
                          <TableCell data-label={t('floaterColCost')} className={NUM}>
                            <MoneyText>{formatRunMoney(tr.costVnd)}</MoneyText>
                          </TableCell>
                        </TableRow>
                      ))}
                    </DataTable>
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
