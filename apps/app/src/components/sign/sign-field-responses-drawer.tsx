// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 23 Package B / Slice 84 (#8634): Collected signer form & pricing responses drawer.
// Displays dynamic structured signer answers and exact Decimal pricing_table/formula totals across
// completed contracts, runs a deterministic data-hygiene pass (100% AI-off: MST mod-11 checksums,
// Decimal outliers, blank expected vs optional fields), exports formula-safe UTF-8 BOM CSV, and
// optionally runs a metered read-only Vy intake check when no confidential records are present.
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import {
  zSignFieldResponseDate,
  type SignEnvelopeFieldResponsesResult,
  type SignFieldResponseColumn,
  type SignFieldResponseRow,
  type SignIntakeCheckResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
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
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import { downloadSignAnalyticsCsv } from '../../lib/sign-analytics-csv.ts';
import { signApi } from '../../lib/sign-api.ts';
import { loadNumberingSettings } from '../../lib/sign-contract-numbering.ts';
import {
  buildFieldResponsesCsv,
  fieldResponsesCsvFilename,
  formatCompletedTimestampVn,
  formatResponseCellForTable,
  isConfidentialFieldResponses,
  resolveRowContractNumber,
  runFieldResponsesHygieneCheck,
  sumResponseTotalsVnd,
  type FieldResponseHygieneFinding,
  type FieldResponseHygieneReport,
} from '../../lib/sign-field-responses.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { Empty, ErrorText } from '../ui.tsx';

const FOCUS_RING_CLASS =
  'rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none';
const MAX_HYGIENE_FINDINGS_SHOWN = 12;

export type FieldResponsesVyState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading'; readonly slug: string }
  | {
      readonly phase: 'ready';
      readonly slug: string;
      readonly outcome: SignIntakeCheckResult['ai'] | 'confidential';
      readonly summary: string | null;
    };

export interface SignFieldResponsesTemplateOption {
  readonly id: string;
  readonly title: string;
}

export interface SignFieldResponsesFolderOption {
  readonly id: string;
  readonly name: string;
}

export interface SignFieldResponsesDrawerViewProps {
  readonly templateId: string;
  readonly folderId: string;
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly templates: readonly SignFieldResponsesTemplateOption[];
  readonly folders: readonly SignFieldResponsesFolderOption[];
  readonly onChangeTemplateId: (next: string) => void;
  readonly onChangeFolderId: (next: string) => void;
  readonly onChangeDateFrom: (next: string) => void;
  readonly onChangeDateTo: (next: string) => void;
  readonly onResetFilters: () => void;
  readonly data: SignEnvelopeFieldResponsesResult | null | undefined;
  readonly isLoading: boolean;
  readonly errorText: string | null;
  readonly exportError: string | null;
  readonly exporting: boolean;
  readonly customNumberPattern?: string | undefined;
  readonly canAskVy: boolean;
  readonly aiOffOrBudgetStop: boolean;
  readonly aiBudgetExhausted: boolean;
  readonly vyState: FieldResponsesVyState;
  readonly announcement: string;
  readonly onExportCsv: () => void;
  readonly onRunVyCheck: () => void;
  readonly summaryHeadingRef?: RefObject<HTMLHeadingElement | null> | undefined;
}

export function SignFieldResponsesDrawerView({
  templateId,
  folderId,
  dateFrom,
  dateTo,
  templates,
  folders,
  onChangeTemplateId,
  onChangeFolderId,
  onChangeDateFrom,
  onChangeDateTo,
  onResetFilters,
  data,
  isLoading,
  errorText,
  exportError,
  exporting,
  customNumberPattern,
  canAskVy,
  aiOffOrBudgetStop,
  aiBudgetExhausted,
  vyState,
  announcement,
  onExportCsv,
  onRunVyCheck,
  summaryHeadingRef,
}: SignFieldResponsesDrawerViewProps) {
  const t = useTranslations('sign.fieldResponses');
  const f = useFormat();
  const idPrefix = useId();
  const internalSummaryRef = useRef<HTMLHeadingElement | null>(null);
  const headingRef = summaryHeadingRef ?? internalSummaryRef;

  const hasFilters = Boolean(templateId || folderId || dateFrom || dateTo);
  const rows: readonly SignFieldResponseRow[] = data?.rows ?? [];
  const columns: readonly SignFieldResponseColumn[] = data?.columns ?? [];
  const hasConfidential = isConfidentialFieldResponses(data);

  const vndSummary = useMemo(() => sumResponseTotalsVnd(rows), [rows]);
  const hygiene: FieldResponseHygieneReport = useMemo(
    () => (data ? runFieldResponsesHygieneCheck(data) : {
      findings: [],
      malformedMstCount: 0,
      outlierCount: 0,
      blankExpectedCount: 0,
      blankOptionalCount: 0,
    }),
    [data],
  );

  const warnFindings = useMemo(
    () => hygiene.findings.filter((item) => item.severity === 'warn'),
    [hygiene.findings],
  );

  const vyBusy = vyState.phase === 'loading';
  const vyDisabledByScope = hasConfidential || rows.length === 0;
  const vyNoteId =
    hasConfidential || (canAskVy && aiOffOrBudgetStop) ? `${idPrefix}-vy-note` : undefined;
  const exportDisabled = exporting || isLoading || rows.length === 0;
  const dateFromInvalid = Boolean(dateFrom && !zSignFieldResponseDate.safeParse(dateFrom).success);
  const dateToInvalid = Boolean(dateTo && !zSignFieldResponseDate.safeParse(dateTo).success);
  const dateRangeInvalid = Boolean(
    dateFromInvalid || dateToInvalid || (dateFrom && dateTo && dateFrom > dateTo),
  );

  const renderFindingLine = (item: FieldResponseHygieneFinding): string => {
    switch (item.kind) {
      case 'malformed_mst':
        return item.reason === 'checksum'
          ? t('findingMalformedMstChecksum', {
              title: item.envelopeTitle,
              column: item.columnLabel,
              value: item.rawValue,
            })
          : t('findingMalformedMstFormat', {
              title: item.envelopeTitle,
              column: item.columnLabel,
              value: item.rawValue,
            });
      case 'decimal_outlier': {
        const formattedVal = item.currency
          ? f.money(item.rawValue, item.currency)
          : item.rawValue;
        const formattedMed =
          item.medianDecimal && item.currency
            ? f.money(item.medianDecimal, item.currency)
            : (item.medianDecimal ?? '');
        if (item.reason === 'non_positive') {
          return t('findingOutlierNonPositive', {
            title: item.envelopeTitle,
            column: item.columnLabel,
            value: formattedVal,
          });
        }
        return item.reason === 'low_outlier'
          ? t('findingOutlierLow', {
              title: item.envelopeTitle,
              column: item.columnLabel,
              value: formattedVal,
              median: formattedMed,
            })
          : t('findingOutlierHigh', {
              title: item.envelopeTitle,
              column: item.columnLabel,
              value: formattedVal,
              median: formattedMed,
            });
      }
      case 'blank_expected':
        return t('findingBlankExpected', {
          title: item.envelopeTitle,
          column: item.columnLabel,
        });
      case 'blank_optional':
        return '';
    }
  };

  const handleResetFiltersClick = () => {
    headingRef.current?.focus();
    onResetFilters();
  };

  return (
    <div className="space-y-4" data-testid="sign-field-responses-panel">
      {/* Polite live region mounts empty initially so opening the drawer announces no static banner. */}
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="sign-field-responses-live"
      >
        {announcement}
      </p>

      {/* Filter controls */}
      <div className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-template`} className="text-xs font-medium text-foreground">
            {t('filterTemplateLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-template`}
            value={templateId}
            onChange={(e) => onChangeTemplateId(e.target.value)}
            className="min-h-11 w-full text-xs [&_select]:min-h-11"
            data-testid="sign-field-responses-filter-template"
          >
            <NativeSelectOption value="">{t('filterTemplateAll')}</NativeSelectOption>
            {templates.map((tpl) => (
              <NativeSelectOption key={tpl.id} value={tpl.id}>
                {tpl.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-folder`} className="text-xs font-medium text-foreground">
            {t('filterFolderLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-folder`}
            value={folderId}
            onChange={(e) => onChangeFolderId(e.target.value)}
            className="min-h-11 w-full text-xs [&_select]:min-h-11"
            data-testid="sign-field-responses-filter-folder"
          >
            <NativeSelectOption value="">{t('filterFolderAll')}</NativeSelectOption>
            {folders.map((fd) => (
              <NativeSelectOption key={fd.id} value={fd.id}>
                {fd.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-date-from`} className="text-xs font-medium text-foreground">
            {t('filterDateFromLabel')}
          </Label>
          <Input
            id={`${idPrefix}-date-from`}
            type="date"
            value={dateFrom}
            aria-invalid={dateFromInvalid || dateRangeInvalid || undefined}
            onChange={(e) => onChangeDateFrom(e.target.value)}
            className="min-h-11 text-xs"
            data-testid="sign-field-responses-filter-from"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-date-to`} className="text-xs font-medium text-foreground">
            {t('filterDateToLabel')}
          </Label>
          <Input
            id={`${idPrefix}-date-to`}
            type="date"
            value={dateTo}
            aria-invalid={dateToInvalid || dateRangeInvalid || undefined}
            onChange={(e) => onChangeDateTo(e.target.value)}
            className="min-h-11 text-xs"
            data-testid="sign-field-responses-filter-to"
          />
        </div>
      </div>

      {/* Summary & CSV export bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3
            ref={headingRef}
            tabIndex={-1}
            className={cn('text-sm font-semibold text-foreground', FOCUS_RING_CLASS)}
            data-testid="sign-field-responses-summary-heading"
          >
            {t('summaryHeading')}
          </h3>
          {!isLoading && !errorText ? (
            <>
              <Badge variant="secondary" className="text-xs tabular-nums" data-testid="sign-field-responses-kpi-contracts">
                {t('kpiContracts', { count: rows.length })}
              </Badge>
              <Badge variant="outline" className="text-xs tabular-nums" data-testid="sign-field-responses-kpi-columns">
                {t('kpiColumns', { count: columns.length })}
              </Badge>
              {vndSummary.totalVnd !== null ? (
                <Badge variant="outline" className="text-xs tabular-nums" data-testid="sign-field-responses-kpi-total">
                  {t('kpiVndTotal', { amount: f.money(vndSummary.totalVnd, 'VND') })}
                </Badge>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasFilters ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 text-xs"
              onClick={handleResetFiltersClick}
              data-testid="sign-field-responses-reset-filters"
            >
              {t('resetFilters')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-disabled={exportDisabled || undefined}
            aria-busy={exporting || undefined}
            className={cn('min-h-11 gap-1.5 text-xs', exportDisabled && 'opacity-60')}
            onClick={() => {
              if (!exportDisabled) onExportCsv();
            }}
            data-testid="sign-field-responses-export-csv"
          >
            <ProjectIcon name="download" className="h-4 w-4" />
            <span>{exporting ? t('exportingCsvButton') : t('exportCsvButton')}</span>
          </Button>
        </div>
      </div>

      {exportError ? <ErrorText>{exportError}</ErrorText> : null}
      {errorText ? <ErrorText>{errorText}</ErrorText> : null}

      {isLoading ? (
        <div
          className="rounded-md border border-border bg-muted/30 p-6 text-center text-sm text-muted-foreground"
          data-testid="sign-field-responses-loading"
        >
          {t('loading')}
        </div>
      ) : null}

      {!isLoading && !errorText && data?.envelopesTruncated ? (
        <Alert data-testid="sign-field-responses-truncated-envelopes">
          <AlertDescription>
            {t('truncatedEnvelopes', {
              total: String(data.totalMatched),
              shown: String(rows.length),
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {!isLoading && !errorText && data?.columnsTruncated ? (
        <Alert data-testid="sign-field-responses-truncated-columns">
          <AlertDescription>{t('truncatedColumns')}</AlertDescription>
        </Alert>
      ) : null}

      {/* Deterministic Data-Hygiene + Optional Metered Vy Review */}
      {!isLoading && !errorText && rows.length > 0 ? (
        <div
          className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs"
          data-testid="sign-field-responses-hygiene-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-foreground">{t('hygieneHeading')}</span>
              <Badge variant="secondary" className="text-xs font-normal">
                {t('hygieneDeterministicBadge')}
              </Badge>
              {hasConfidential ? (
                <Badge
                  variant="outline"
                  className="text-xs"
                  data-testid="sign-field-responses-confidential-badge"
                >
                  {t('vyConfidentialBadge')}
                </Badge>
              ) : null}
            </div>

            {canAskVy ? (
              <AiActionButton
                type="button"
                variant="secondary"
                size="sm"
                aiModule="sign"
                blockedReason={
                  hasConfidential
                    ? t('vyConfidentialNote')
                    : aiOffOrBudgetStop
                      ? aiBudgetExhausted
                        ? t('vyBudgetNote')
                        : t('vyOffNote')
                      : null
                }
                {...(vyNoteId !== undefined ? { blockedReasonId: vyNoteId } : {})}
                aria-disabled={vyBusy || vyDisabledByScope || aiOffOrBudgetStop || undefined}
                aria-busy={vyBusy || undefined}
                onClick={() => {
                  if (!vyBusy && !vyDisabledByScope && !aiOffOrBudgetStop) {
                    onRunVyCheck();
                  }
                }}
                className={cn(
                  'min-h-11 text-xs',
                  vyBusy && 'cursor-wait opacity-70',
                  !vyBusy && (vyDisabledByScope || aiOffOrBudgetStop) && 'cursor-not-allowed opacity-60',
                )}
                data-testid="sign-field-responses-vy-btn"
              >
                {vyBusy
                  ? t('vyCheckingButton')
                  : vyState.phase === 'ready'
                    ? t('vyAgainButton')
                    : t('vyButton')}
              </AiActionButton>
            ) : null}
          </div>

          {hasConfidential ? (
            <p
              id={vyNoteId}
              className="text-xs text-muted-foreground"
              data-testid="sign-field-responses-confidential-note"
            >
              {t('vyConfidentialNote')}
            </p>
          ) : canAskVy && aiOffOrBudgetStop ? (
            <p
              id={vyNoteId}
              className="text-xs text-muted-foreground"
              data-testid="sign-field-responses-ai-off-note"
            >
              {aiBudgetExhausted ? t('vyBudgetNote') : t('vyOffNote')}
            </p>
          ) : null}

          {warnFindings.length === 0 && hygiene.blankOptionalCount === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="sign-field-responses-hygiene-clean">
              {t('hygieneAllClear')}
            </p>
          ) : (
            <div className="space-y-1.5">
              <p className="text-xs text-foreground" data-testid="sign-field-responses-hygiene-summary">
                {t('hygieneSummaryCounts', {
                  mst: String(hygiene.malformedMstCount),
                  outliers: String(hygiene.outlierCount),
                  blankReq: String(hygiene.blankExpectedCount),
                  blankOpt: String(hygiene.blankOptionalCount),
                })}
              </p>
              {warnFindings.length > 0 ? (
                <ul className="space-y-1" data-testid="sign-field-responses-hygiene-list">
                  {warnFindings.slice(0, MAX_HYGIENE_FINDINGS_SHOWN).map((item) => (
                    <li
                      key={item.id}
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                      data-testid={`sign-field-responses-finding-${item.kind}`}
                    >
                      {renderFindingLine(item)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {hygiene.blankOptionalCount > 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="sign-field-responses-blank-optional">
                  {t('findingBlankOptionalSummary', { count: hygiene.blankOptionalCount })}
                </p>
              ) : null}
            </div>
          )}

          {vyState.phase === 'ready' && !hasConfidential && (vyState.outcome === 'used' || !aiOffOrBudgetStop) ? (
            <div
              className="space-y-1 rounded-md border border-dashed border-proposal bg-proposal/10 p-2.5 text-xs"
              data-testid="sign-field-responses-vy-advisory"
            >
              {vyState.outcome === 'used' && vyState.summary ? (
                <>
                  <Badge variant="proposal" className="text-xs">
                    {t('vyAdvisoryBadge')}
                  </Badge>
                  <p className="mt-1 break-words text-foreground">{vyState.summary}</p>
                </>
              ) : (
                <p className="text-muted-foreground">
                  {vyState.outcome === 'off'
                    ? t('vyOffNote')
                    : vyState.outcome === 'budget'
                      ? t('vyBudgetNote')
                      : t('vyFallbackNote')}
                </p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Table or Empty state */}
      {!isLoading && !errorText ? (
        rows.length === 0 ? (
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
        ) : (
          <div className="space-y-2">
            {columns.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="sign-field-responses-no-fields-hint">
                {t('noFieldsHint')}
              </p>
            ) : null}
            <div
              role="region"
              aria-label={t('tableRegionLabel')}
              tabIndex={0}
              className={cn(
                'overflow-x-auto rounded-md border border-border',
                FOCUS_RING_CLASS,
              )}
              data-testid="sign-field-responses-table-region"
            >
              <Table className="text-xs" data-testid="sign-field-responses-table">
                <TableHeader className="bg-muted/40 [&_th]:text-muted-foreground">
                  <TableRow className="hover:bg-transparent">
                    <TableHead scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium">
                      {t('colContractNumber')}
                    </TableHead>
                    <TableHead scope="col" className="min-w-44 px-3 py-2.5 font-medium">
                      {t('colTitle')}
                    </TableHead>
                    <TableHead scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium">
                      {t('colCompletedAt')}
                    </TableHead>
                    <TableHead scope="col" className="min-w-36 px-3 py-2.5 font-medium">
                      {t('colSigner')}
                    </TableHead>
                    <TableHead scope="col" className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                      {t('colTotalValue')}
                    </TableHead>
                    {columns.map((col) => (
                      <TableHead
                        key={col.columnKey}
                        scope="col"
                        className={cn(
                          'min-w-32 px-3 py-2.5 font-medium',
                          (col.fieldType === 'pricing_table' ||
                            col.fieldType === 'formula' ||
                            col.fieldType === 'number') &&
                            'text-right',
                        )}
                        data-testid={`sign-field-responses-col-${col.columnKey}`}
                      >
                        <span className="break-words">{col.label}</span>
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const contractNo = resolveRowContractNumber(row, customNumberPattern);
                    const completedLabel = formatCompletedTimestampVn(row.completedAt) || t('emptyCell');
                    const totalLabel = row.totalDecimal
                      ? row.totalCurrency
                        ? f.money(row.totalDecimal, row.totalCurrency)
                        : row.totalDecimal
                      : t('emptyCell');

                    return (
                      <TableRow
                        key={row.envelopeId}
                        className="hover:bg-muted/20"
                        data-testid={`sign-field-responses-row-${row.envelopeId}`}
                      >
                        <TableCell className="whitespace-nowrap px-3 py-2.5 font-mono text-xs tabular-nums text-foreground">
                          {contractNo || t('emptyCell')}
                        </TableCell>
                        <TableCell className="max-w-xs break-words px-3 py-2.5 text-xs font-medium text-foreground">
                          {row.title}
                        </TableCell>
                        <TableCell className="whitespace-nowrap px-3 py-2.5 font-mono text-xs tabular-nums text-muted-foreground">
                          {completedLabel}
                        </TableCell>
                        <TableCell className="max-w-xs break-words px-3 py-2.5 text-xs">
                          <div className="font-medium text-foreground">
                            {row.signerName ?? t('emptyCell')}
                          </div>
                          {row.signerEmail ? (
                            <div className="text-muted-foreground">{row.signerEmail}</div>
                          ) : null}
                          {row.signerRole ? (
                            <div className="text-muted-foreground">{row.signerRole}</div>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs font-medium tabular-nums text-foreground">
                          {totalLabel}
                        </TableCell>
                        {columns.map((col) => {
                          const cell = row.cells[col.columnKey];
                          const rendered = formatResponseCellForTable(cell, col, {
                            yesLabel: t('yesValue'),
                            noLabel: t('noValue'),
                            formatMoney: f.money,
                          });
                          const isNumeric =
                            col.fieldType === 'pricing_table' ||
                            col.fieldType === 'formula' ||
                            col.fieldType === 'number';
                          return (
                            <TableCell
                              key={col.columnKey}
                              className={cn(
                                'max-w-xs break-words px-3 py-2.5 text-xs',
                                isNumeric && 'text-right font-mono tabular-nums',
                                rendered ? 'text-foreground' : 'text-muted-foreground',
                              )}
                              data-testid={`sign-field-responses-cell-${row.envelopeId}-${col.columnKey}`}
                            >
                              {rendered || t('emptyCell')}
                            </TableCell>
                          );
                        })}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}

export interface SignFieldResponsesDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly slug: string;
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined;
  readonly initialTemplateId?: string | null | undefined;
  readonly initialTemplateTitle?: string | null | undefined;
  readonly initialFolderId?: string | null | undefined;
  readonly templates?: readonly SignFieldResponsesTemplateOption[] | undefined;
  readonly folders?: readonly SignFieldResponsesFolderOption[] | undefined;
  readonly canAskVy?: boolean | undefined;
}

export function SignFieldResponsesDrawer({
  open,
  onOpenChange,
  slug,
  triggerRef,
  initialTemplateId = null,
  initialTemplateTitle = null,
  initialFolderId = null,
  templates: providedTemplates,
  folders: providedFolders,
  canAskVy = true,
}: SignFieldResponsesDrawerProps) {
  const t = useTranslations('sign.fieldResponses');
  const common = useTranslations('common');
  const locale = useLocale();
  const activeLang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

  const [stateSlug, setStateSlug] = useState<string>(slug);
  const [templateId, setTemplateId] = useState<string>(() => initialTemplateId ?? '');
  const [folderId, setFolderId] = useState<string>(() => initialFolderId ?? '');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [announcement, setAnnouncement] = useState<string>('');
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<boolean>(false);
  const [vyState, setVyState] = useState<FieldResponsesVyState>({ phase: 'idle' });
  const [customPattern, setCustomPattern] = useState<string | undefined>(
    () => loadNumberingSettings(slug)?.pattern,
  );

  const summaryHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const wasOpenRef = useRef(open);
  const prevSlugRef = useRef(slug);
  const vySeqRef = useRef(0);

  const isCurrentSlug = stateSlug === slug;
  const activeTemplateId = isCurrentSlug ? templateId : (initialTemplateId ?? '');
  const activeFolderId = isCurrentSlug ? folderId : (initialFolderId ?? '');
  const activeDateFrom = isCurrentSlug ? dateFrom : '';
  const activeDateTo = isCurrentSlug ? dateTo : '';
  const activeAnnouncement = isCurrentSlug ? announcement : '';
  const activeExportError = isCurrentSlug ? exportError : null;
  const activeExporting = isCurrentSlug ? exporting : false;
  const activeCustomPattern = isCurrentSlug
    ? customPattern
    : loadNumberingSettings(slug)?.pattern;
  const activeVyState: FieldResponsesVyState =
    vyState.phase !== 'idle' && vyState.slug === slug ? vyState : { phase: 'idle' };

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    const slugChanged = prevSlugRef.current !== slug;
    prevSlugRef.current = slug;
    if ((open && !wasOpen) || slugChanged) {
      vySeqRef.current += 1;
      setStateSlug(slug);
      setTemplateId(initialTemplateId ?? '');
      setFolderId(initialFolderId ?? '');
      setDateFrom('');
      setDateTo('');
      setAnnouncement('');
      setExportError(null);
      setExporting(false);
      setVyState({ phase: 'idle' });
      setCustomPattern(loadNumberingSettings(slug)?.pattern);
      return;
    }
    if (!open && wasOpen && !slugChanged) {
      vySeqRef.current += 1;
      const triggerEl = triggerRef?.current;
      if (triggerEl && typeof document !== 'undefined' && document.activeElement !== triggerEl) {
        triggerEl.focus();
      }
    }
  }, [open, initialTemplateId, initialFolderId, slug, triggerRef]);

  const validDateFrom = !activeDateFrom || zSignFieldResponseDate.safeParse(activeDateFrom).success;
  const validDateTo = !activeDateTo || zSignFieldResponseDate.safeParse(activeDateTo).success;
  const validDateRange =
    validDateFrom && validDateTo && (!activeDateFrom || !activeDateTo || activeDateFrom <= activeDateTo);

  const responsesQuery = useQuery({
    queryKey: [
      'sign',
      'envelope',
      'field_responses',
      slug,
      activeTemplateId,
      activeFolderId,
      activeDateFrom,
      activeDateTo,
    ],
    queryFn: () =>
      signApi.getFieldResponses({
        ...(activeTemplateId ? { templateId: activeTemplateId } : {}),
        ...(activeFolderId ? { folderId: activeFolderId } : {}),
        ...(activeDateFrom ? { dateFrom: activeDateFrom } : {}),
        ...(activeDateTo ? { dateTo: activeDateTo } : {}),
      }),
    enabled: open && Boolean(slug) && validDateRange,
    staleTime: 15_000,
    retry: false,
  });

  const templatesQuery = useQuery({
    queryKey: ['sign', 'templates', 'field-responses-options', slug],
    queryFn: () => signApi.listTemplates({ limit: 50 }),
    enabled: open && Boolean(slug) && providedTemplates === undefined,
    staleTime: 60_000,
    retry: false,
  });

  const foldersQuery = useQuery({
    queryKey: ['sign', 'folders', 'field-responses-options', slug],
    queryFn: () => signApi.listFolders(),
    enabled: open && Boolean(slug) && providedFolders === undefined,
    staleTime: 60_000,
    retry: false,
  });

  const templateOptions = useMemo<readonly SignFieldResponsesTemplateOption[]>(() => {
    const base =
      providedTemplates ??
      (templatesQuery.data?.items?.map((item) => ({ id: item.id, title: item.title })) ?? []);
    if (
      initialTemplateId &&
      initialTemplateTitle &&
      !base.some((item) => item.id === initialTemplateId)
    ) {
      return [{ id: initialTemplateId, title: initialTemplateTitle }, ...base];
    }
    return base;
  }, [providedTemplates, templatesQuery.data, initialTemplateId, initialTemplateTitle]);

  const folderOptions = useMemo<readonly SignFieldResponsesFolderOption[]>(
    () =>
      providedFolders ??
      (foldersQuery.data?.items?.map((item) => ({ id: item.id, name: item.name })) ?? []),
    [providedFolders, foldersQuery.data],
  );

  const data = responsesQuery.data;
  const hasConfidential = isConfidentialFieldResponses(data);
  const aiAvailability = useAiAvailability('sign', {
    enabled: open && Boolean(slug) && canAskVy && !hasConfidential,
  });
  const aiOffOrBudgetStop =
    aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop';

  const handleResetFilters = () => {
    vySeqRef.current += 1;
    setStateSlug(slug);
    setTemplateId('');
    setFolderId('');
    setDateFrom('');
    setDateTo('');
    setVyState({ phase: 'idle' });
    setAnnouncement(t('announceFiltersReset'));
  };

  const handleExportCsv = () => {
    if (!data || data.rows.length === 0 || activeExporting) return;
    setStateSlug(slug);
    setExportError(null);
    setExporting(true);
    try {
      const csv = buildFieldResponsesCsv(data, {
        headers: {
          contractNumber: t('colContractNumber'),
          title: t('colTitle'),
          completedAt: t('colCompletedAt'),
          signerName: t('colSigner'),
          signerEmail: t('colSignerEmail'),
          signerRole: t('colSignerRole'),
          totalValue: t('colTotalValue'),
          currency: t('colCurrency'),
        },
        yesLabel: t('yesValue'),
        noLabel: t('noValue'),
        customNumberPattern: activeCustomPattern,
      });
      const todayYmd = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      const activeTemplateTitle =
        templateOptions.find((item) => item.id === activeTemplateId)?.title ?? null;
      downloadSignAnalyticsCsv(fieldResponsesCsvFilename(todayYmd, activeTemplateTitle), csv);
      setAnnouncement(
        t('announceCsvExported', {
          rows: String(data.rows.length),
          cols: String(data.columns.length),
        }),
      );
    } catch (err) {
      setExportError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const handleRunVyCheck = async () => {
    if (!data || data.rows.length === 0 || activeVyState.phase === 'loading') return;
    const requestSlug = slug;
    const hygiene = runFieldResponsesHygieneCheck(data);
    const warnCount = hygiene.findings.filter((item) => item.severity === 'warn').length;

    if (hasConfidential) {
      setVyState({ phase: 'ready', slug: requestSlug, outcome: 'confidential', summary: null });
      setAnnouncement(t('announceVyChecked', { count: String(warnCount) }));
      return;
    }

    if (!canAskVy || aiOffOrBudgetStop) {
      setVyState({
        phase: 'ready',
        slug: requestSlug,
        outcome: aiAvailability.status === 'budgetStop' ? 'budget' : 'off',
        summary: null,
      });
      setAnnouncement(t('announceVyChecked', { count: String(warnCount) }));
      return;
    }

    const flaggedEnvelopeId = hygiene.findings.find((item) => item.severity === 'warn')?.envelopeId;
    const targetEnvelopeId = flaggedEnvelopeId ?? data.rows[0]?.envelopeId;
    if (!targetEnvelopeId) return;

    const seq = vySeqRef.current + 1;
    vySeqRef.current = seq;
    setVyState({ phase: 'loading', slug: requestSlug });

    try {
      const res = await signApi.checkIntake({
        envelopeId: targetEnvelopeId,
        language: activeLang,
      });
      if (vySeqRef.current !== seq) return;
      setVyState({
        phase: 'ready',
        slug: requestSlug,
        outcome: res.ai,
        summary: res.ai === 'used' ? res.summary : null,
      });
      setAnnouncement(t('announceVyChecked', { count: String(warnCount) }));
    } catch {
      if (vySeqRef.current !== seq) return;
      setVyState({ phase: 'ready', slug: requestSlug, outcome: 'failed', summary: null });
      setAnnouncement(t('announceVyChecked', { count: String(warnCount) }));
    }
  };

  const loadError = responsesQuery.isError ? t('loadError') : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-5xl"
        closeLabel={common('close')}
        {...(triggerRef && isCurrentSlug ? { finalFocus: () => triggerRef.current ?? true } : {})}
        data-testid="sign-field-responses-drawer"
      >
        <DialogHeader>
          <DialogTitle className="text-lg font-semibold [overflow-wrap:anywhere]">
            {t('title')}
          </DialogTitle>
          <DialogDescription className="text-xs [overflow-wrap:anywhere]">
            {t('subtitle')}
          </DialogDescription>
        </DialogHeader>

        <SignFieldResponsesDrawerView
          templateId={activeTemplateId}
          folderId={activeFolderId}
          dateFrom={activeDateFrom}
          dateTo={activeDateTo}
          templates={templateOptions}
          folders={folderOptions}
          onChangeTemplateId={(next) => {
            setStateSlug(slug);
            setTemplateId(next);
            setVyState({ phase: 'idle' });
          }}
          onChangeFolderId={(next) => {
            setStateSlug(slug);
            setFolderId(next);
            setVyState({ phase: 'idle' });
          }}
          onChangeDateFrom={(next) => {
            setStateSlug(slug);
            setDateFrom(next);
            setVyState({ phase: 'idle' });
          }}
          onChangeDateTo={(next) => {
            setStateSlug(slug);
            setDateTo(next);
            setVyState({ phase: 'idle' });
          }}
          onResetFilters={handleResetFilters}
          data={data}
          isLoading={responsesQuery.isLoading}
          errorText={loadError}
          exportError={activeExportError}
          exporting={activeExporting}
          customNumberPattern={activeCustomPattern}
          canAskVy={canAskVy}
          aiOffOrBudgetStop={aiOffOrBudgetStop}
          aiBudgetExhausted={aiAvailability.status === 'budgetStop'}
          vyState={activeVyState}
          announcement={activeAnnouncement}
          onExportCsv={handleExportCsv}
          onRunVyCheck={() => void handleRunVyCheck()}
          summaryHeadingRef={summaryHeadingRef}
        />

        <DialogFooter className="border-t border-border/60 pt-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="sign-field-responses-close-btn"
          >
            {t('closeButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
