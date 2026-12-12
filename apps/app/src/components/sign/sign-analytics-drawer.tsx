// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 13 Package AV / Slice 62 (#8144): Completion rate and turnaround analytics drawer
// with By Staff / By Template tabs, deterministic 3-line performance insights (100% AI-off),
// and formula-safe UTF-8 CSV export.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import {
  SIGN_ANALYTICS_WINDOWS,
  type SignAnalyticsSummaryResult,
  type SignAnalyticsWindowDays,
} from '@ludy/kernel-contract';
import {
  buildSignStaffAnalyticsCsv,
  buildSignTemplateAnalyticsCsv,
  downloadSignAnalyticsCsv,
  signAnalyticsCsvFilename,
  type SignAnalyticsCsvHeaders,
} from '../../lib/sign-analytics-csv.ts';
import { signApi } from '../../lib/sign-api.ts';

export type SignAnalyticsTab = 'staff' | 'template';

export function buildAnalyticsInsights(
  summary: SignAnalyticsSummaryResult,
  locale: 'vi' | 'en',
  standaloneLabel: string,
  unknownTemplateLabel: string,
): string[] {
  const isEn = locale === 'en';
  if (summary.overall.sentCount === 0) {
    return [
      isEn
        ? `No envelopes were sent in the last ${summary.windowDays} days.`
        : `Chưa có hồ sơ nào được gửi ký trong ${summary.windowDays} ngày qua.`,
    ];
  }

  const lines: string[] = [];
  const rateText =
    summary.overall.completionRatePct !== null ? `${summary.overall.completionRatePct}%` : '-';
  const turnaroundPart =
    summary.overall.medianTurnaroundHours !== null && summary.overall.avgTurnaroundHours !== null
      ? isEn
        ? ` (median ${summary.overall.medianTurnaroundHours}h, avg ${summary.overall.avgTurnaroundHours}h).`
        : ` (trung vị ${summary.overall.medianTurnaroundHours} giờ, trung bình ${summary.overall.avgTurnaroundHours} giờ).`
      : '.';
  lines.push(
    isEn
      ? `${summary.windowDays}-day completion rate is ${rateText} (${summary.overall.completedCount}/${summary.overall.sentCount} completed)${turnaroundPart}`
      : `Tỷ lệ hoàn tất ${summary.windowDays} ngày đạt ${rateText} (${summary.overall.completedCount}/${summary.overall.sentCount} đã ký)${turnaroundPart}`,
  );

  const topStaff = summary.byStaff[0];
  if (topStaff) {
    const staffRate = topStaff.completionRatePct !== null ? `${topStaff.completionRatePct}%` : '-';
    lines.push(
      isEn
        ? `Most active sender: ${topStaff.displayName} (${topStaff.sentCount} sent, ${staffRate} completed).`
        : `Nhân sự gửi nhiều nhất: ${topStaff.displayName} (${topStaff.sentCount} hồ sơ, tỷ lệ hoàn tất ${staffRate}).`,
    );
  }

  const topTemplate = summary.byTemplate[0];
  if (topTemplate) {
    const tplName =
      topTemplate.kind === 'standalone'
        ? standaloneLabel
        : topTemplate.templateTitle?.trim() || unknownTemplateLabel;
    const tplRate =
      topTemplate.completionRatePct !== null ? `${topTemplate.completionRatePct}%` : '-';
    const droppedCount = summary.overall.declinedCount + summary.overall.expiredCount;
    const dropSuffix =
      droppedCount > 0
        ? isEn
          ? ` ${droppedCount} envelope(s) declined or expired overall.`
          : ` Tổng cộng có ${droppedCount} hồ sơ bị từ chối hoặc hết hạn.`
        : '';
    lines.push(
      isEn
        ? `Top volume source: ${tplName} (${topTemplate.sentCount} sent, ${tplRate} completed).${dropSuffix}`
        : `Nguồn gửi nhiều nhất: ${tplName} (${topTemplate.sentCount} hồ sơ, tỷ lệ hoàn tất ${tplRate}).${dropSuffix}`,
    );
  }

  return lines.slice(0, 3);
}

function formatRate(value: string | null): string {
  return value !== null ? `${value}%` : '-';
}

function formatHours(value: string | null, unitText: (hours: string) => string): string {
  return value !== null ? unitText(value) : '-';
}

export interface SignAnalyticsDrawerViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  windowDays: SignAnalyticsWindowDays;
  onWindowChange: (next: SignAnalyticsWindowDays) => void;
  activeTab: SignAnalyticsTab;
  onTabChange: (next: SignAnalyticsTab) => void;
  summary: SignAnalyticsSummaryResult | null | undefined;
  isLoading: boolean;
  isError: boolean;
  onExportStaffCsv: () => void;
  onExportTemplateCsv: () => void;
}

export function SignAnalyticsDrawerView({
  open,
  onOpenChange,
  windowDays,
  onWindowChange,
  activeTab,
  onTabChange,
  summary,
  isLoading,
  isError,
  onExportStaffCsv,
  onExportTemplateCsv,
}: SignAnalyticsDrawerViewProps) {
  const t = useTranslations('sign');
  const common = useTranslations('common');
  const locale = useLocale();
  const activeLang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

  const standaloneLabel = t('analytics.standaloneLabel');
  const unknownTemplateLabel = t('analytics.unknownTemplateLabel');
  const formatHoursLabel = (hours: string) => t('analytics.hoursValue', { hours });

  const insights = summary
    ? buildAnalyticsInsights(summary, activeLang, standaloneLabel, unknownTemplateLabel)
    : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] max-w-4xl overflow-y-auto"
        closeLabel={common('close')}
        data-testid="sign-analytics-drawer"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg font-semibold">
            <NavIcon name="reports" className="h-5 w-5 text-primary" />
            <span>{t('analytics.title')}</span>
          </DialogTitle>
          <DialogDescription>{t('analytics.subtitle')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 p-1"
              role="group"
              aria-label={t('analytics.windowGroupLabel')}
            >
              {SIGN_ANALYTICS_WINDOWS.map((days) => (
                <Button
                  key={days}
                  type="button"
                  size="sm"
                  variant={windowDays === days ? 'default' : 'ghost'}
                  className="min-h-11 px-3"
                  aria-pressed={windowDays === days}
                  data-testid={`sign-analytics-window-${days}`}
                  onClick={() => onWindowChange(days)}
                >
                  {t('analytics.windowDays', { days: String(days) })}
                </Button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 gap-1.5"
                disabled={!summary || summary.byStaff.length === 0}
                data-testid="sign-analytics-export-staff-csv"
                onClick={onExportStaffCsv}
              >
                <ProjectIcon name="download" className="h-4 w-4" />
                <span>{t('analytics.exportStaffCsv')}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 gap-1.5"
                disabled={!summary || summary.byTemplate.length === 0}
                data-testid="sign-analytics-export-template-csv"
                onClick={onExportTemplateCsv}
              >
                <ProjectIcon name="download" className="h-4 w-4" />
                <span>{t('analytics.exportTemplateCsv')}</span>
              </Button>
            </div>
          </div>

          {isLoading ? (
            <div
              className="rounded-md border border-border bg-muted/30 p-6 text-center text-sm text-muted-foreground"
              data-testid="sign-analytics-loading"
            >
              {t('analytics.loading')}
            </div>
          ) : isError ? (
            <div
              className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
              role="alert"
            >
              {t('analytics.loadError')}
            </div>
          ) : summary ? (
            <>
              {summary.truncated ? (
                <div
                  className="flex items-start gap-2 rounded-md border border-border bg-muted/60 px-3 py-2.5 text-xs text-foreground"
                  role="status"
                  data-testid="sign-analytics-truncated-notice"
                >
                  <NavIcon
                    name="info"
                    className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                  />
                  <span>{t('analytics.truncatedNotice', { count: String(summary.scannedCount) })}</span>
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5" data-testid="sign-analytics-kpis">
                <div className="rounded-md border border-border bg-card p-3">
                  <div className="text-xs text-muted-foreground">{t('analytics.kpiSent')}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {summary.overall.sentCount}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-card p-3">
                  <div className="text-xs text-muted-foreground">{t('analytics.kpiCompleted')}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {summary.overall.completedCount}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-card p-3">
                  <div className="text-xs text-muted-foreground">{t('analytics.kpiRate')}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {formatRate(summary.overall.completionRatePct)}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-card p-3">
                  <div className="text-xs text-muted-foreground">{t('analytics.kpiAvgTurnaround')}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {formatHours(summary.overall.avgTurnaroundHours, formatHoursLabel)}
                  </div>
                </div>
                <div className="col-span-2 rounded-md border border-border bg-card p-3 sm:col-span-1">
                  <div className="text-xs text-muted-foreground">
                    {t('analytics.kpiMedianTurnaround')}
                  </div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {formatHours(summary.overall.medianTurnaroundHours, formatHoursLabel)}
                  </div>
                </div>
              </div>

              <div
                className="rounded-md border border-border bg-muted/30 p-3"
                data-testid="sign-analytics-insights"
              >
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {t('analytics.insightsTitle')}
                  </span>
                  <Badge variant="secondary" className="text-xs font-normal">
                    {t('analytics.insightsDeterministicBadge')}
                  </Badge>
                </div>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {insights.map((line, idx) => (
                    <li key={idx}>{line}</li>
                  ))}
                </ul>
              </div>

              <div className="space-y-3">
                <div
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 p-1"
                  role="tablist"
                  aria-label={t('analytics.tabGroupLabel')}
                >
                  <Button
                    type="button"
                    role="tab"
                    size="sm"
                    variant={activeTab === 'staff' ? 'default' : 'ghost'}
                    className="min-h-11 px-4"
                    aria-selected={activeTab === 'staff'}
                    data-testid="sign-analytics-tab-staff"
                    onClick={() => onTabChange('staff')}
                  >
                    {t('analytics.tabByStaff', { count: String(summary.byStaff.length) })}
                  </Button>
                  <Button
                    type="button"
                    role="tab"
                    size="sm"
                    variant={activeTab === 'template' ? 'default' : 'ghost'}
                    className="min-h-11 px-4"
                    aria-selected={activeTab === 'template'}
                    data-testid="sign-analytics-tab-template"
                    onClick={() => onTabChange('template')}
                  >
                    {t('analytics.tabByTemplate', { count: String(summary.byTemplate.length) })}
                  </Button>
                </div>

                {activeTab === 'staff' ? (
                  summary.byStaff.length === 0 ? (
                    <div
                      role="tabpanel"
                      className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
                      data-testid="sign-analytics-empty-staff"
                    >
                      {t('analytics.emptyState')}
                    </div>
                  ) : (
                    <div role="tabpanel" className="rounded-md border border-border">
                      <Table
                        className="text-xs"
                        data-testid="sign-analytics-staff-table"
                      >
                        <TableHeader className="bg-muted/40 [&_th]:text-muted-foreground">
                          <TableRow className="hover:bg-transparent">
                            <TableHead scope="col" className="px-3 py-2.5 font-medium">
                              {t('analytics.colStaff')}
                            </TableHead>
                            <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                              {t('analytics.colSent')}
                            </TableHead>
                            <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                              {t('analytics.colCompleted')}
                            </TableHead>
                            <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                              {t('analytics.colInProgress')}
                            </TableHead>
                            <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                              {t('analytics.colDeclined')}
                            </TableHead>
                            <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                              {t('analytics.colExpired')}
                            </TableHead>
                            <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                              {t('analytics.colCompletionRate')}
                            </TableHead>
                            <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                              {t('analytics.colAvgTurnaround')}
                            </TableHead>
                            <TableHead scope="col" className="px-3 py-2.5 text-right font-medium">
                              {t('analytics.colMedianTurnaround')}
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {summary.byStaff.map((row) => (
                            <TableRow key={row.userId} className="hover:bg-muted/20">
                              <TableCell className="px-3 py-2.5 text-xs font-medium text-foreground">
                                {row.displayName}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.sentCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.completedCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.inProgressCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.declinedCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.expiredCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs font-medium tabular-nums">
                                {formatRate(row.completionRatePct)}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {formatHours(row.avgTurnaroundHours, formatHoursLabel)}
                              </TableCell>
                              <TableCell className="px-3 py-2.5 text-right text-xs tabular-nums">
                                {formatHours(row.medianTurnaroundHours, formatHoursLabel)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )
                ) : summary.byTemplate.length === 0 ? (
                  <div
                    role="tabpanel"
                    className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
                    data-testid="sign-analytics-empty-template"
                  >
                    {t('analytics.emptyState')}
                  </div>
                ) : (
                  <div role="tabpanel" className="rounded-md border border-border">
                    <Table
                      className="text-xs"
                      data-testid="sign-analytics-template-table"
                    >
                      <TableHeader className="bg-muted/40 [&_th]:text-muted-foreground">
                        <TableRow className="hover:bg-transparent">
                          <TableHead scope="col" className="px-3 py-2.5 font-medium">
                            {t('analytics.colTemplate')}
                          </TableHead>
                          <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                            {t('analytics.colSent')}
                          </TableHead>
                          <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                            {t('analytics.colCompleted')}
                          </TableHead>
                          <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                            {t('analytics.colInProgress')}
                          </TableHead>
                          <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                            {t('analytics.colDeclined')}
                          </TableHead>
                          <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                            {t('analytics.colExpired')}
                          </TableHead>
                          <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                            {t('analytics.colCompletionRate')}
                          </TableHead>
                          <TableHead scope="col" className="px-2 py-2.5 text-right font-medium">
                            {t('analytics.colAvgTurnaround')}
                          </TableHead>
                          <TableHead scope="col" className="px-3 py-2.5 text-right font-medium">
                            {t('analytics.colMedianTurnaround')}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {summary.byTemplate.map((row) => {
                          const rowKey = row.templateId ?? 'standalone';
                          const label =
                            row.kind === 'standalone'
                              ? standaloneLabel
                              : row.templateTitle?.trim() || unknownTemplateLabel;
                          return (
                            <TableRow key={rowKey} className="hover:bg-muted/20">
                              <TableCell className="px-3 py-2.5 text-xs font-medium text-foreground">
                                <span className={cn(row.kind === 'standalone' && 'text-muted-foreground')}>
                                  {label}
                                </span>
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.sentCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.completedCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.inProgressCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.declinedCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {row.expiredCount}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs font-medium tabular-nums">
                                {formatRate(row.completionRatePct)}
                              </TableCell>
                              <TableCell className="px-2 py-2.5 text-right text-xs tabular-nums">
                                {formatHours(row.avgTurnaroundHours, formatHoursLabel)}
                              </TableCell>
                              <TableCell className="px-3 py-2.5 text-right text-xs tabular-nums">
                                {formatHours(row.medianTurnaroundHours, formatHoursLabel)}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface SignAnalyticsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
}

export function SignAnalyticsDrawer({ open, onOpenChange, slug }: SignAnalyticsDrawerProps) {
  const t = useTranslations('sign');
  const [windowDays, setWindowDays] = useState<SignAnalyticsWindowDays>(30);
  const [activeTab, setActiveTab] = useState<SignAnalyticsTab>('staff');

  const analyticsQuery = useQuery({
    queryKey: ['sign', 'analytics', 'summary', slug, windowDays],
    queryFn: () => signApi.getAnalyticsSummary({ windowDays }),
    enabled: open,
  });

  const buildHeaders = (nameHeader: string): SignAnalyticsCsvHeaders => ({
    name: nameHeader,
    sentCount: t('analytics.colSent'),
    completedCount: t('analytics.colCompleted'),
    inProgressCount: t('analytics.colInProgress'),
    declinedCount: t('analytics.colDeclined'),
    expiredCount: t('analytics.colExpired'),
    completionRatePct: t('analytics.colCompletionRate'),
    avgTurnaroundHours: t('analytics.colAvgTurnaround'),
    medianTurnaroundHours: t('analytics.colMedianTurnaround'),
  });

  const todayYmd = new Date().toISOString().slice(0, 10);

  const handleExportStaffCsv = () => {
    const data = analyticsQuery.data;
    if (!data || data.byStaff.length === 0) return;
    const csv = buildSignStaffAnalyticsCsv(data.byStaff, buildHeaders(t('analytics.colStaff')));
    downloadSignAnalyticsCsv(signAnalyticsCsvFilename('staff', windowDays, todayYmd), csv);
  };

  const handleExportTemplateCsv = () => {
    const data = analyticsQuery.data;
    if (!data || data.byTemplate.length === 0) return;
    const csv = buildSignTemplateAnalyticsCsv(
      data.byTemplate,
      buildHeaders(t('analytics.colTemplate')),
      t('analytics.standaloneLabel'),
      t('analytics.unknownTemplateLabel'),
    );
    downloadSignAnalyticsCsv(signAnalyticsCsvFilename('template', windowDays, todayYmd), csv);
  };

  return (
    <SignAnalyticsDrawerView
      open={open}
      onOpenChange={onOpenChange}
      windowDays={windowDays}
      onWindowChange={setWindowDays}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      summary={analyticsQuery.data}
      isLoading={analyticsQuery.isLoading}
      isError={analyticsQuery.isError}
      onExportStaffCsv={handleExportStaffCsv}
      onExportTemplateCsv={handleExportTemplateCsv}
    />
  );
}
