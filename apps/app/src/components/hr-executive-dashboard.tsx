// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7C (#5380): Executive HR & Payroll Dashboard component.
// Displays 4 deterministic KPIs, 3 department trend series (6 or 12 months),
// formula-safe Excel (.xlsx) & PDF exports, and read-only Ly executive digest (`hr.executive_digest`).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState, type KeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Decimal } from '@ludy/l10n-vn';
import type {
  HrExecutiveDashboardResult,
  HrExecutiveDigestResult,
  HrExecutiveWindowMonths,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right tabular-nums';
const PHONE_TARGET = 'max-md:min-h-11';
const PHONE_SELECT = 'max-md:[&_select]:min-h-11';

export type TrendTab = 'payroll' | 'overtime' | 'headcount';
export const TREND_TABS: readonly TrendTab[] = ['payroll', 'overtime', 'headcount'];

export function nextTrendTab(current: TrendTab, key: string): TrendTab | null {
  const index = TREND_TABS.indexOf(current);
  if (index === -1) return null;
  if (key === 'ArrowRight') return TREND_TABS[(index + 1) % TREND_TABS.length]!;
  if (key === 'ArrowLeft') return TREND_TABS[(index - 1 + TREND_TABS.length) % TREND_TABS.length]!;
  if (key === 'Home') return TREND_TABS[0]!;
  if (key === 'End') return TREND_TABS[TREND_TABS.length - 1]!;
  return null;
}

export function isForbiddenQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return err.status === 403 || err.code === 'FORBIDDEN' || err.data?.code === 'FORBIDDEN';
}

function downloadBase64File(filename: string, contentType: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: contentType });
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

function formatDecimalPct(raw: string, locale: string): string {
  return locale === 'vi' ? `${raw.replace('.', ',')}%` : `${raw}%`;
}

function shareWidthClass(value: string, maxVal: InstanceType<typeof Decimal>): string {
  if (maxVal.lte(0)) return 'w-0';
  const ratio = new Decimal(value).dividedBy(maxVal).times(100);
  if (ratio.gte(90)) return 'w-full';
  if (ratio.gte(75)) return 'w-3/4';
  if (ratio.gte(50)) return 'w-1/2';
  if (ratio.gte(25)) return 'w-1/4';
  if (ratio.gt(0)) return 'w-1/6';
  return 'w-0';
}

export function HrExecutiveDashboard({
  dashboardOverride,
  digestOverride,
  errorOverride,
  entitiesOverride,
  selectedEntityOverride,
}: {
  dashboardOverride?: HrExecutiveDashboardResult | undefined;
  digestOverride?: HrExecutiveDigestResult | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  selectedEntityOverride?: string | undefined;
}) {
  const t = useTranslations('hrPayroll.executive');
  const tc = useTranslations('hrPayroll.coworker');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const [months, setMonths] = useState<HrExecutiveWindowMonths>(6);
  const [legalEntityId, setLegalEntityId] = useState('');
  const [trendTab, setTrendTab] = useState<TrendTab>('payroll');
  const [digestResult, setDigestResult] = useState<HrExecutiveDigestResult | null>(digestOverride ?? null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const tabRefs = useRef<Record<TrendTab, HTMLButtonElement | null>>({
    payroll: null,
    overtime: null,
    headcount: null,
  });

  const entitiesQuery = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    enabled: dashboardOverride === undefined && entitiesOverride === undefined,
    ...ONCE,
  });

  const dashboardQuery = useQuery({
    ...orpc.hr.executive.dashboard.queryOptions({
      input: {
        months,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: dashboardOverride === undefined && errorOverride === undefined,
    ...ONCE,
  });

  const exportFile = useMutation({
    onMutate: () => setExportNotice(null),
    mutationFn: async (format: 'xlsx' | 'pdf') => {
      const targetEntity =
        legalEntityId || selectedEntityOverride || dashboardOverride?.legalEntityId || dashboardQuery.data?.legalEntityId;
      const res = await client.hr.executive.exportFile({
        months,
        format,
        lang: locale,
        ...(targetEntity ? { legalEntityId: targetEntity } : {}),
        ...(dashboardOverride?.asOfMonth ? { asOfMonth: dashboardOverride.asOfMonth } : {}),
      });
      downloadBase64File(res.filename, res.contentType, res.dataBase64);
      return res;
    },
    onSuccess: (res) => setExportNotice(res.filename),
  });

  const askDigest = useMutation({
    mutationFn: async () => {
      const targetEntity =
        legalEntityId || selectedEntityOverride || dashboardOverride?.legalEntityId || dashboardQuery.data?.legalEntityId;
      return client.hr.executive.digest({
        months,
        lang: locale,
        ...(targetEntity ? { legalEntityId: targetEntity } : {}),
        ...(dashboardOverride?.asOfMonth ? { asOfMonth: dashboardOverride.asOfMonth } : {}),
      });
    },
    onSuccess: (res) => setDigestResult(res),
  });

  const entities = entitiesOverride ?? entitiesQuery.data ?? [];
  const activeLegalEntityId = legalEntityId || selectedEntityOverride || '';
  const queryError = errorOverride ?? (dashboardOverride === undefined ? dashboardQuery.error : null);
  const data = errorOverride !== undefined ? undefined : (dashboardOverride ?? dashboardQuery.data);
  const activeDigest = digestOverride ?? digestResult;

  if (
    dashboardOverride === undefined &&
    queryError &&
    isForbiddenQueryError(queryError) &&
    !activeLegalEntityId &&
    entities.length <= 1
  ) {
    return null;
  }

  const selectedEntity = activeLegalEntityId || data?.legalEntityId || '';
  const maxDeptCost = (data?.departments ?? []).reduce(
    (max, d) => (new Decimal(d.windowEmployerCost).gt(max) ? new Decimal(d.windowEmployerCost) : max),
    new Decimal(0),
  );

  const handleEntityChange = (nextId: string) => {
    setLegalEntityId(nextId);
    setDigestResult(null);
    setExportNotice(null);
  };

  const handleMonthsChange = (nextMonths: HrExecutiveWindowMonths) => {
    setMonths(nextMonths);
    setDigestResult(null);
    setExportNotice(null);
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, current: TrendTab) => {
    const next = nextTrendTab(current, e.key);
    if (!next) return;
    e.preventDefault();
    setTrendTab(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <section className="mb-6 min-w-0 space-y-4" aria-label={t('title')} data-testid="hr-executive-dashboard">
      <Card padding="md" className="block min-w-0">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              <Badge variant="outline">{t('deterministicBadge')}</Badge>
              {data && (
                <Badge variant="secondary" data-testid="hr-exec-as-of">
                  {t('asOfBadge', { month: data.asOfMonth })}
                </Badge>
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {entities.length > 1 && (
              <div className="flex items-center gap-2">
                <Label htmlFor="hr-exec-entity" className="text-xs text-muted-foreground">
                  {t('legalEntityLabel')}
                </Label>
                <NativeSelect
                  id="hr-exec-entity"
                  className={PHONE_SELECT}
                  value={selectedEntity}
                  onChange={(e) => handleEntityChange(e.target.value)}
                  data-testid="hr-exec-entity-select"
                >
                  {!selectedEntity && (
                    <NativeSelectOption value="">{t('selectLegalEntity')}</NativeSelectOption>
                  )}
                  {entities.map((ent) => (
                    <NativeSelectOption key={ent.id} value={ent.id}>
                      {ent.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="flex items-center gap-1" role="group" aria-label={t('windowLabel')}>
              <Button
                type="button"
                size="sm"
                variant={months === 6 ? 'default' : 'outline'}
                aria-pressed={months === 6}
                className={PHONE_TARGET}
                onClick={() => handleMonthsChange(6)}
                data-testid="hr-exec-window-6"
              >
                {t('window6m')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={months === 12 ? 'default' : 'outline'}
                aria-pressed={months === 12}
                className={PHONE_TARGET}
                onClick={() => handleMonthsChange(12)}
                data-testid="hr-exec-window-12"
              >
                {t('window12m')}
              </Button>
            </div>

            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={exportFile.isPending && exportFile.variables === 'xlsx'}
              disabled={!data || exportFile.isPending}
              onClick={() => exportFile.mutate('xlsx')}
              data-testid="hr-exec-export-xlsx"
            >
              {t('exportXlsx')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={exportFile.isPending && exportFile.variables === 'pdf'}
              disabled={!data || exportFile.isPending}
              onClick={() => exportFile.mutate('pdf')}
              data-testid="hr-exec-export-pdf"
            >
              {t('exportPdf')}
            </Button>
          </div>
        </div>

        {exportFile.error && (
          <div className="mt-3">
            <ErrorText>{errorMessage(exportFile.error)}</ErrorText>
          </div>
        )}
        {exportNotice && (
          <div className="mt-3 print:hidden" data-testid="hr-exec-export-notice">
            <Notice>{t('exportDownloaded', { filename: exportNotice })}</Notice>
          </div>
        )}

        {dashboardOverride === undefined && errorOverride === undefined && dashboardQuery.isPending ? (
          <div className="mt-4">
            <TableSkeleton columns={4} rows={2} />
          </div>
        ) : queryError ? (
          <div className="mt-4" role="alert" data-testid="hr-exec-error">
            <ErrorText>{errorMessage(queryError)}</ErrorText>
          </div>
        ) : !data ? null : (
          <div className="mt-4 space-y-4">
            {/* 4 Deterministic KPI Cards */}
            <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="hr-exec-kpis">
              <Card padding="sm" className="min-w-0" data-testid="hr-exec-kpi-headcount">
                <p className="text-xs text-muted-foreground">{t('kpiHeadcount')}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {data.kpis.activeHeadcount}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('kpiHeadcountMeta', {
                    hires: String(data.kpis.newHiresCount),
                    leavers: String(data.kpis.leaversCount),
                  })}
                </p>
              </Card>

              <Card padding="sm" className="min-w-0" data-testid="hr-exec-kpi-turnover">
                <p className="text-xs text-muted-foreground">{t('kpiTurnover')}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {formatDecimalPct(data.kpis.turnoverRatePct, locale)}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('kpiTurnoverMeta', {
                    leavers: String(data.kpis.leaversCount),
                    start: String(data.kpis.startHeadcount),
                  })}
                </p>
              </Card>

              <Card padding="sm" className="min-w-0" data-testid="hr-exec-kpi-payroll">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <p className="text-xs text-muted-foreground">{t('kpiPayrollEmployerCost')}</p>
                  {data.kpis.latestPayrollStatus === 'draft' && (
                    <Badge variant="outline" data-testid="hr-exec-kpi-payroll-draft">
                      {t('kpiPayrollDraftBadge')}
                    </Badge>
                  )}
                </div>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {f.money(data.kpis.payrollEmployerCostTotal, 'VND')}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('kpiPayrollMeta', {
                    gross: f.money(data.kpis.payrollGrossTotal, 'VND'),
                    net: f.money(data.kpis.payrollNetTotal, 'VND'),
                  })}
                </p>
              </Card>

              <Card padding="sm" className="min-w-0" data-testid="hr-exec-kpi-leave">
                <p className="text-xs text-muted-foreground">{t('kpiLeaveLiability')}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {f.money(data.kpis.leaveLiabilityAmount, 'VND')}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('kpiLeaveMeta', {
                    days: data.kpis.remainingLeaveDaysTotal,
                    employees: String(data.kpis.leaveLiabilityEmployees),
                  })}
                </p>
              </Card>
            </div>

            {/* Department Cost Share & Summary */}
            {data.departments.length > 0 && (
              <div className="space-y-2 rounded-md border bg-muted/20 p-3" data-testid="hr-exec-dept-summary">
                <p className="text-xs font-medium text-foreground">
                  {t('deptShareTitle', { months: String(data.windowMonths) })}
                </p>
                <div className="space-y-2">
                  {data.departments.map((dept) => (
                    <div key={dept.departmentId ?? 'unassigned'} className="space-y-1 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          {dept.departmentId === null ? t('unassignedDept') : dept.departmentName}
                        </span>
                        <span className="tabular-nums text-muted-foreground">
                          {f.money(dept.windowEmployerCost, 'VND')} ({dept.activeHeadcount})
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                        <div className={`h-full rounded-full bg-primary ${shareWidthClass(dept.windowEmployerCost, maxDeptCost)}`} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 3 Department Trend Series Tabs */}
            <div className="space-y-3" data-testid="hr-exec-trends">
              <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label={t('trendsLabel')}>
                <Button
                  ref={(el) => {
                    tabRefs.current.payroll = el;
                  }}
                  id="hr-exec-tab-payroll"
                  type="button"
                  role="tab"
                  aria-selected={trendTab === 'payroll'}
                  aria-controls="hr-exec-tabpanel-payroll"
                  tabIndex={trendTab === 'payroll' ? 0 : -1}
                  size="sm"
                  variant={trendTab === 'payroll' ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  onClick={() => setTrendTab('payroll')}
                  onKeyDown={(e) => handleTabKeyDown(e, 'payroll')}
                  data-testid="hr-exec-tab-payroll"
                >
                  {t('tabPayroll')}
                </Button>
                <Button
                  ref={(el) => {
                    tabRefs.current.overtime = el;
                  }}
                  id="hr-exec-tab-overtime"
                  type="button"
                  role="tab"
                  aria-selected={trendTab === 'overtime'}
                  aria-controls="hr-exec-tabpanel-overtime"
                  tabIndex={trendTab === 'overtime' ? 0 : -1}
                  size="sm"
                  variant={trendTab === 'overtime' ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  onClick={() => setTrendTab('overtime')}
                  onKeyDown={(e) => handleTabKeyDown(e, 'overtime')}
                  data-testid="hr-exec-tab-overtime"
                >
                  {t('tabOvertime')}
                </Button>
                <Button
                  ref={(el) => {
                    tabRefs.current.headcount = el;
                  }}
                  id="hr-exec-tab-headcount"
                  type="button"
                  role="tab"
                  aria-selected={trendTab === 'headcount'}
                  aria-controls="hr-exec-tabpanel-headcount"
                  tabIndex={trendTab === 'headcount' ? 0 : -1}
                  size="sm"
                  variant={trendTab === 'headcount' ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  onClick={() => setTrendTab('headcount')}
                  onKeyDown={(e) => handleTabKeyDown(e, 'headcount')}
                  data-testid="hr-exec-tab-headcount"
                >
                  {t('tabHeadcount')}
                </Button>
              </div>

              <div
                id="hr-exec-tabpanel-payroll"
                role="tabpanel"
                aria-labelledby="hr-exec-tab-payroll"
                hidden={trendTab !== 'payroll'}
                data-testid="hr-exec-tabpanel-payroll"
              >
                {trendTab === 'payroll' && (
                  <DataTable
                    head={[t('colMonth'), t('colDepartment'), t('colPaid'), t('colGross'), t('colNet'), t('colEmployerCost')]}
                    numeric={[2, 3, 4, 5]}
                  >
                    {data.trends.payrollByDepartment.map((p) => (
                      <TableRow key={`${p.month}:${p.departmentId ?? 'unassigned'}`} data-testid="hr-exec-payroll-row">
                        <TableCell>{p.month}</TableCell>
                        <TableCell>{p.departmentId === null ? t('unassignedDept') : p.departmentName}</TableCell>
                        <TableCell className={NUM}>{p.headcount}</TableCell>
                        <TableCell className={NUM}>{f.money(p.gross, 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(p.net, 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(p.employerCost, 'VND')}</TableCell>
                      </TableRow>
                    ))}
                  </DataTable>
                )}
              </div>

              <div
                id="hr-exec-tabpanel-overtime"
                role="tabpanel"
                aria-labelledby="hr-exec-tab-overtime"
                hidden={trendTab !== 'overtime'}
                data-testid="hr-exec-tabpanel-overtime"
              >
                {trendTab === 'overtime' && (
                  <DataTable
                    head={[t('colMonth'), t('colDepartment'), t('colOtHours'), t('colOtRequests')]}
                    numeric={[2, 3]}
                  >
                    {data.trends.overtimeByDepartment.map((o) => (
                      <TableRow key={`${o.month}:${o.departmentId ?? 'unassigned'}`} data-testid="hr-exec-overtime-row">
                        <TableCell>{o.month}</TableCell>
                        <TableCell>{o.departmentId === null ? t('unassignedDept') : o.departmentName}</TableCell>
                        <TableCell className={NUM}>{o.overtimeHours}</TableCell>
                        <TableCell className={NUM}>{o.requestCount}</TableCell>
                      </TableRow>
                    ))}
                  </DataTable>
                )}
              </div>

              <div
                id="hr-exec-tabpanel-headcount"
                role="tabpanel"
                aria-labelledby="hr-exec-tab-headcount"
                hidden={trendTab !== 'headcount'}
                data-testid="hr-exec-tabpanel-headcount"
              >
                {trendTab === 'headcount' && (
                  <DataTable
                    head={[t('colMonth'), t('colDepartment'), t('colActive'), t('colNewHires'), t('colLeavers'), t('colTurnover')]}
                    numeric={[2, 3, 4, 5]}
                  >
                    {data.trends.headcountByDepartment.map((h) => (
                      <TableRow key={`${h.month}:${h.departmentId ?? 'unassigned'}`} data-testid="hr-exec-headcount-row">
                        <TableCell>{h.month}</TableCell>
                        <TableCell>{h.departmentId === null ? t('unassignedDept') : h.departmentName}</TableCell>
                        <TableCell className={NUM}>{h.activeHeadcount}</TableCell>
                        <TableCell className={NUM}>{h.newHires}</TableCell>
                        <TableCell className={NUM}>{h.leavers}</TableCell>
                        <TableCell className={NUM}>{formatDecimalPct(h.turnoverRatePct, locale)}</TableCell>
                      </TableRow>
                    ))}
                  </DataTable>
                )}
              </div>
            </div>

            {/* AI Coworker Ly Executive Digest */}
            <Card padding="md" className="block border-dashed border-proposal/70" data-testid="hr-exec-digest-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{tc('executiveDigestTitle')}</h3>
                  {activeDigest && (
                    <Badge variant={activeDigest.ai.ok ? 'proposal' : 'outline'} data-testid="hr-exec-digest-badge">
                      {t(`aiStates.${activeDigest.ai.reason}`)}
                    </Badge>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={askDigest.isPending}
                  onClick={() => askDigest.mutate()}
                  data-testid="hr-exec-digest-btn"
                >
                  {askDigest.isPending ? tc('executiveDigestAsking') : tc('executiveDigestAsk')}
                </Button>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{tc('executiveDigestNote')}</p>
              <div aria-live="polite" aria-atomic="true" data-testid="hr-exec-digest-live">
                {askDigest.error && (
                  <div className="mt-2">
                    <ErrorText>{errorMessage(askDigest.error)}</ErrorText>
                  </div>
                )}
                {activeDigest && (
                  <div className="mt-3 space-y-2 text-sm" data-testid="hr-exec-digest-body">
                    <p className="font-medium text-foreground">{activeDigest.summary}</p>
                    <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                      {activeDigest.highlights.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </Card>
          </div>
        )}
      </Card>
    </section>
  );
}
