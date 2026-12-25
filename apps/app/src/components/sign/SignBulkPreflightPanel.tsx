// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Bulk Send CSV/XLSX Pre-Flight Dry-Run & 1-Click Row Cleanup panel (#12412, Wave 42D Slice 130).
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import type {
  BulkPreflightMissingColumnIssue,
  BulkPreflightReport,
  BulkPreflightRowIssue,
} from '../../features/sign/bulk-csv-preflight.ts';

type PreflightFilterMode = 'all' | 'errors' | 'cleanup';

const INITIAL_VISIBLE_ISSUE_ROWS = 25;

export interface SignBulkPreflightPanelProps {
  readonly report: BulkPreflightReport;
  readonly onAutoClean: () => void;
  readonly onDownloadErrorCsv: () => void;
  readonly lastCleanSummary?: string | null | undefined;
  readonly className?: string | undefined;
}

export function formatPreflightFieldName(
  field: string,
  t: ReturnType<typeof useTranslations<'sign.bulk.preflight'>>,
): string {
  if (field === 'name') return t('fields.name');
  if (field === 'email') return t('fields.email');
  if (field === 'phone') return t('fields.phone');
  return `{{${field}}}`;
}

export function formatPreflightRowIssue(
  issue: BulkPreflightRowIssue,
  t: ReturnType<typeof useTranslations<'sign.bulk.preflight'>>,
): string {
  switch (issue.code) {
    case 'missing_name':
      return t('issues.missing_name');
    case 'missing_email':
      return t('issues.missing_email');
    case 'invalid_email':
      return t('issues.invalid_email', { value: issue.detail ?? '' });
    case 'duplicate_email':
      return t('issues.duplicate_email', { row: String(issue.duplicateOfRowIndex ?? 1) });
    case 'extra_whitespace': {
      const fields = (issue.detail ?? issue.field)
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => formatPreflightFieldName(part, t))
        .join(', ');
      return t('issues.extra_whitespace', { fields });
    }
    case 'invalid_phone':
      return t('issues.invalid_phone');
    case 'phone_too_long':
      return t('issues.phone_too_long');
    case 'missing_merge_var':
      return t('issues.missing_merge_var', { field: `{{${issue.field}}}` });
    case 'merge_var_too_long':
      return t('issues.merge_var_too_long', { field: `{{${issue.field}}}` });
    case 'tag_injection_stripped':
      return t('issues.tag_injection_stripped', { field: `{{${issue.field}}}` });
  }
}

function formatMissingColumnIssue(
  issue: BulkPreflightMissingColumnIssue,
  t: ReturnType<typeof useTranslations<'sign.bulk.preflight'>>,
): string {
  switch (issue.code) {
    case 'missing_name_column':
      return t('missingColumns.name');
    case 'missing_email_column':
      return t('missingColumns.email');
    case 'missing_merge_var_column':
      return t('missingColumns.mergeVar', { field: `{{${issue.field}}}` });
  }
}

export function SignBulkPreflightPanel({
  report,
  onAutoClean,
  onDownloadErrorCsv,
  lastCleanSummary,
  className,
}: SignBulkPreflightPanelProps) {
  const t = useTranslations('sign.bulk.preflight');
  const headingId = useId();
  const [filterMode, setFilterMode] = useState<PreflightFilterMode>('all');
  const [showAllIssues, setShowAllIssues] = useState(false);

  const cleanupIssueCount = useMemo(
    () => report.issueRows.filter((r) => r.hasExtraWhitespace || r.isDuplicateRepeat).length,
    [report.issueRows],
  );

  const effectiveFilter: PreflightFilterMode =
    filterMode === 'errors' && report.errorRows === 0
      ? 'all'
      : filterMode === 'cleanup' && cleanupIssueCount === 0
        ? 'all'
        : filterMode;

  const filteredIssueRows = useMemo(() => {
    if (effectiveFilter === 'errors') {
      return report.errorRowsList;
    }
    if (effectiveFilter === 'cleanup') {
      return report.issueRows.filter((r) => r.hasExtraWhitespace || r.isDuplicateRepeat);
    }
    return report.issueRows;
  }, [effectiveFilter, report.errorRowsList, report.issueRows]);

  const visibleIssueRows = showAllIssues
    ? filteredIssueRows
    : filteredIssueRows.slice(0, INITIAL_VISIBLE_ISSUE_ROWS);

  const statusBadge = report.hasBlockingIssues
    ? {
        variant: 'destructive' as const,
        label: t('badgeErrors', { count: String(report.errorRows + report.missingRequiredColumns.length) }),
      }
    : report.warningRows > 0
      ? { variant: 'warning' as const, label: t('badgeWarnings', { count: String(report.warningRows) }) }
      : { variant: 'success' as const, label: t('badgeReady') };

  const liveSummary = report.hasBlockingIssues
    ? t('liveBlockingSummary', {
        ready: String(report.readyRows),
        total: String(report.totalRows),
        errors: String(report.errorRows),
        duplicates: String(report.duplicateEmailRows),
        whitespace: String(report.extraWhitespaceRows),
      })
    : report.warningRows > 0 && report.extraWhitespaceRows > 0
      ? t('liveWarningSummary', {
          ready: String(report.readyRows),
          total: String(report.totalRows),
          whitespace: String(report.extraWhitespaceRows),
        })
      : report.warningRows > 0
        ? t('liveGeneralWarningSummary', {
            ready: String(report.readyRows),
            total: String(report.totalRows),
            warnings: String(report.warningRows),
          })
        : t('liveReadySummary', { total: String(report.totalRows) });

  return (
    <section
      aria-labelledby={headingId}
      className={cn('space-y-3 rounded-lg border border-border bg-muted/25 p-4', className)}
      data-testid="sign-bulk-preflight-panel"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={headingId} className="text-sm font-semibold text-foreground">
              {t('heading')}
            </h3>
            <Badge variant={statusBadge.variant} data-testid="sign-bulk-preflight-status-badge">
              {statusBadge.label}
            </Badge>
            <Badge variant="outline" data-testid="sign-bulk-preflight-ai-off-badge">
              {t('aiOffBadge')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={report.canAutoClean ? 'default' : 'outline'}
            size="sm"
            className="min-h-11"
            disabled={!report.canAutoClean}
            onClick={onAutoClean}
            data-testid="sign-bulk-preflight-clean-btn"
          >
            {t('autoCleanButton')}
          </Button>
          {report.errorRows > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={onDownloadErrorCsv}
              data-testid="sign-bulk-preflight-download-errors-btn"
            >
              {t('downloadErrorsButton', { count: String(report.errorRows) })}
            </Button>
          ) : null}
        </div>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={cn(
          'text-xs leading-relaxed',
          report.hasBlockingIssues ? 'font-medium text-destructive' : 'text-muted-foreground',
        )}
        data-testid="sign-bulk-preflight-status"
      >
        {liveSummary}
      </p>

      {lastCleanSummary ? (
        <Alert data-testid="sign-bulk-preflight-clean-feedback">
          <AlertDescription className="text-xs">{lastCleanSummary}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap gap-1.5" data-testid="sign-bulk-preflight-metrics">
        <Badge variant="success" className="tabular-nums">
          {t('metricReady', { ready: String(report.readyRows), total: String(report.totalRows) })}
        </Badge>
        {report.errorRows > 0 ? (
          <Badge variant="destructive" className="tabular-nums">
            {t('metricErrors', { count: String(report.errorRows) })}
          </Badge>
        ) : null}
        {report.duplicateEmailRows > 0 ? (
          <Badge variant="outline" className="tabular-nums" data-testid="sign-bulk-preflight-metric-duplicates">
            {t('metricDuplicates', { count: String(report.duplicateEmailRows) })}
          </Badge>
        ) : null}
        {report.extraWhitespaceRows > 0 ? (
          <Badge variant="warning" className="tabular-nums" data-testid="sign-bulk-preflight-metric-whitespace">
            {t('metricWhitespace', { count: String(report.extraWhitespaceRows) })}
          </Badge>
        ) : null}
        {report.invalidEmailRows > 0 ? (
          <Badge variant="outline" className="tabular-nums">
            {t('metricInvalidEmail', { count: String(report.invalidEmailRows) })}
          </Badge>
        ) : null}
        {report.missingEmailRows > 0 ? (
          <Badge variant="outline" className="tabular-nums">
            {t('metricMissingEmail', { count: String(report.missingEmailRows) })}
          </Badge>
        ) : null}
        {report.missingNameRows > 0 ? (
          <Badge variant="outline" className="tabular-nums">
            {t('metricMissingName', { count: String(report.missingNameRows) })}
          </Badge>
        ) : null}
        {report.missingMergeVarRows > 0 ? (
          <Badge variant="outline" className="tabular-nums">
            {t('metricMissingMergeVar', { count: String(report.missingMergeVarRows) })}
          </Badge>
        ) : null}
      </div>

      {report.missingRequiredColumns.length > 0 ? (
        <Alert
          variant="destructive"
          className="border-destructive/30 bg-destructive/10"
          data-testid="sign-bulk-preflight-missing-columns"
        >
          <AlertDescription className="space-y-1 text-xs">
            <p className="font-medium text-foreground">{t('missingColumnsHeading')}</p>
            <ul className="list-disc space-y-0.5 pl-4">
              {report.missingRequiredColumns.map((col, idx) => (
                <li key={`${col.code}-${col.field}-${idx}`}>{formatMissingColumnIssue(col, t)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {report.totalRows > 0 && !report.hasBlockingIssues && report.issueRows.length === 0 ? (
        <div
          className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-xs font-medium text-foreground"
          data-testid="sign-bulk-preflight-ready-banner"
        >
          {t('readyBanner', { count: String(report.totalRows) })}
        </div>
      ) : null}

      {report.issueRows.length > 0 ? (
        <div className="space-y-2" data-testid="sign-bulk-preflight-issues-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              {t('issuesTableHeading', { count: String(filteredIssueRows.length) })}
            </p>
            {report.errorRows > 0 || cleanupIssueCount > 0 ? (
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label={t('filterGroupLabel')}
              >
                <Button
                  type="button"
                  size="sm"
                  variant={effectiveFilter === 'all' ? 'secondary' : 'ghost'}
                  className="min-h-11 text-xs sm:min-h-9"
                  aria-pressed={effectiveFilter === 'all'}
                  onClick={() => {
                    setFilterMode('all');
                    setShowAllIssues(false);
                  }}
                  data-testid="sign-bulk-preflight-filter-all"
                >
                  {t('filterAll', { count: String(report.issueRows.length) })}
                </Button>
                {report.errorRows > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={effectiveFilter === 'errors' ? 'secondary' : 'ghost'}
                    className="min-h-11 text-xs sm:min-h-9"
                    aria-pressed={effectiveFilter === 'errors'}
                    onClick={() => {
                      setFilterMode('errors');
                      setShowAllIssues(false);
                    }}
                    data-testid="sign-bulk-preflight-filter-errors"
                  >
                    {t('filterErrors', { count: String(report.errorRows) })}
                  </Button>
                ) : null}
                {cleanupIssueCount > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={effectiveFilter === 'cleanup' ? 'secondary' : 'ghost'}
                    className="min-h-11 text-xs sm:min-h-9"
                    aria-pressed={effectiveFilter === 'cleanup'}
                    onClick={() => {
                      setFilterMode('cleanup');
                      setShowAllIssues(false);
                    }}
                    data-testid="sign-bulk-preflight-filter-cleanup"
                  >
                    {t('filterCleanup', { count: String(cleanupIssueCount) })}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="overflow-hidden rounded-lg border border-border bg-background">
            <Table
              className="min-w-[540px] [&_td]:whitespace-normal"
              container={{
                tabIndex: 0,
                role: 'region',
                'aria-label': t('issuesTableAriaLabel'),
                className: 'max-h-72 overflow-auto',
              }}
              data-testid="sign-bulk-preflight-issues-table"
            >
              <TableHeader className="sticky top-0 z-10 bg-muted [&_th]:bg-muted">
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col">{t('colRow')}</TableHead>
                  <TableHead scope="col">{t('colRecipient')}</TableHead>
                  <TableHead scope="col">{t('colSeverity')}</TableHead>
                  <TableHead scope="col">{t('colIssues')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleIssueRows.map((row) => (
                  <TableRow
                    key={row.rowIndex}
                    data-testid={`sign-bulk-preflight-issue-row-${row.rowIndex}`}
                  >
                    <TableCell className="tabular-nums text-xs text-muted-foreground">
                      #{row.rowIndex}
                    </TableCell>
                    <TableCell className="text-xs">
                      <div className="font-medium text-foreground [overflow-wrap:anywhere]">
                        {row.name || '-'}
                      </div>
                      <div className="text-muted-foreground [overflow-wrap:anywhere]">
                        {row.email || '-'}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant={row.errors.length > 0 ? 'destructive' : 'warning'}>
                        {row.errors.length > 0 ? t('severityError') : t('severityWarning')}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs">
                      <ul className="space-y-1">
                        {row.errors.map((issue, idx) => (
                          <li
                            key={`err-${issue.code}-${idx}`}
                            className="text-destructive [overflow-wrap:anywhere]"
                          >
                            {formatPreflightRowIssue(issue, t)}
                          </li>
                        ))}
                        {row.warnings.map((issue, idx) => (
                          <li
                            key={`warn-${issue.code}-${idx}`}
                            className="text-warning [overflow-wrap:anywhere]"
                          >
                            {formatPreflightRowIssue(issue, t)}
                          </li>
                        ))}
                      </ul>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          {filteredIssueRows.length > INITIAL_VISIBLE_ISSUE_ROWS ? (
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 text-xs"
                onClick={() => setShowAllIssues((prev) => !prev)}
                data-testid="sign-bulk-preflight-toggle-all-btn"
              >
                {showAllIssues
                  ? t('showFewerIssuesButton', { count: String(INITIAL_VISIBLE_ISSUE_ROWS) })
                  : t('showAllIssuesButton', { count: String(filteredIssueRows.length) })}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
