// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards Slice 5 (#11660, Refs #11253):
// Renders standard-specific bilingual International Financial Statements (US GAAP, UK GAAP, IFRS for SMEs):
// Balance Sheet / Statement of Financial Position, Income Statement / Profit and Loss Account / Statement
// of Profit or Loss, and Direct Cash Flow Statement in org baseCurrency with balanced/diff status badges
// and a deterministic Ly active-standard context card (100% AI-off, zero coworker chat buttons, zero HTKK XML).
import { Fragment, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  type InternationalBalanceSheetOut,
  type InternationalCashFlowDirectOut,
  type InternationalIncomeStatementOut,
  type InternationalStatementsPayload,
  type IntlReportSectionOut,
  type IntlUnmappedRowOut,
  type StatementsVariance,
  type StatementVarianceMap,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { formatMoney } from '../../lib/format.ts';
import {
  buildInternationalStatementsPrintHtml,
  internationalStatementsPrintFilename,
  openPrintableInternationalStatements,
  sameOriginStylesheetHrefs,
} from '../../lib/intl-statements-print.ts';
import {
  buildInternationalStatementsCsv,
  computeInternationalFinancialRatios,
  downloadInternationalStatementsCsv,
  formatIntlRatioMultiple,
  formatIntlRatioPercent,
  internationalStatementsCsvFilename,
  type IntlFinancialRatioItem,
  type IntlRatioKey,
} from '../../lib/intl-statements-ratios-csv.ts';
import { columnAmount, type StatementCompare, type StatementComparison } from '../../lib/ledger.ts';
import {
  computeFallbackLineVariance,
  formatDeltaMoney,
  varianceAmountToneClass,
} from '../../lib/statement-variance.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { DataTable, ErrorText, MoneyText, TOTAL_RULE } from '../ui.tsx';
import { StatementVarianceCommentaryCard, VariancePctBadge } from './statement-drilldown-sheet.tsx';

const NUM = 'text-right tabular-nums';

export type InternationalCompareMode = 'both' | StatementCompare;

export interface InternationalStatementLineClick {
  statement: 'b01' | 'b02';
  lineCode: string;
  lineLabel: string;
}

export interface InternationalStatementsPanelProps {
  international: InternationalStatementsPayload;
  period: { from: string; to: string; period?: string; kind?: 'month' | 'quarter' | 'year' };
  slug?: string | undefined;
  orgName?: string | undefined;
  legalEntityId?: string | undefined;
  orgMatchesSlug?: boolean | undefined;
  mixedCharts?: boolean | undefined;
  comparison?: StatementComparison | undefined;
  cashFlowLastYear?: { period: string; from: string; to: string; amounts: Record<string, string> } | null | undefined;
  variance?: StatementsVariance | undefined;
  compareMode?: InternationalCompareMode | undefined;
  onCompareModeChange?: ((next: InternationalCompareMode) => void) | undefined;
  onExportExcel?: (() => void) | undefined;
  isExportingExcel?: boolean | undefined;
  exportExcelError?: string | null | undefined;
  activeDrilldown?: { statement: 'b01' | 'b02'; lineCode: string } | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}

interface IntlPanelComparisonColumn {
  key: 'startOfYear' | 'previous' | 'lastYear';
  head: string;
  deltaAmountHead: string;
  deltaPctHead: string;
  amounts: Record<string, string>;
  variance?: StatementVarianceMap | null | undefined;
  balanced?: boolean | undefined;
  unmapped: number;
}

function ComparisonCells({
  statement,
  lineCode,
  amount,
  currency,
  locale,
  comparisons,
}: {
  statement: 'b01' | 'b02' | 'b03';
  lineCode: string;
  amount: string;
  currency: string;
  locale: 'vi' | 'en';
  comparisons: readonly IntlPanelComparisonColumn[];
}) {
  if (comparisons.length === 0) return null;
  return (
    <>
      {comparisons.map((col) => {
        const prior = columnAmount(col.amounts, lineCode);
        const lineVariance = col.variance?.[lineCode] ?? computeFallbackLineVariance(amount, prior, currency);
        return (
          <Fragment key={col.key}>
            <TableCell className={NUM} data-testid={`intl-prior-${statement}-${col.key}-${lineCode}`}>
              <MoneyText>{formatMoney(prior, locale, currency)}</MoneyText>
            </TableCell>
            <TableCell
              className={cn(NUM, varianceAmountToneClass(lineVariance.direction))}
              data-testid={`intl-delta-amt-${statement}-${col.key}-${lineCode}`}
            >
              <MoneyText>{formatDeltaMoney(lineVariance.deltaVnd, locale, currency)}</MoneyText>
            </TableCell>
            <TableCell className={NUM}>
              <VariancePctBadge
                deltaPct={lineVariance.deltaPct}
                direction={lineVariance.direction}
                testId={`intl-delta-pct-${statement}-${col.key}-${lineCode}`}
              />
            </TableCell>
          </Fragment>
        );
      })}
    </>
  );
}

function ComparisonWarnings({ comparisons }: { comparisons: readonly IntlPanelComparisonColumn[] }) {
  const t = useTranslations('globalBooks');
  return (
    <>
      {comparisons.map((col) => (
        <Fragment key={col.key}>
          {col.balanced === false && (
            <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
              {t('statements.compareUnbalanced', { column: col.head })}
            </Alert>
          )}
          {col.unmapped > 0 && (
            <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
              {t('statements.compareUnmapped', { column: col.head, count: String(col.unmapped) })}
            </Alert>
          )}
        </Fragment>
      ))}
    </>
  );
}

function DrilldownLineCell({
  label,
  statement,
  lineCode,
  indent = false,
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  label: string;
  statement?: 'b01' | 'b02' | undefined;
  lineCode: string;
  indent?: boolean;
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('globalBooks');
  if (!onLineClick || !statement) {
    return <TableCell className={indent ? 'pl-5 text-foreground' : 'text-foreground'}>{label}</TableCell>;
  }
  const isExpanded = activeLineCode === lineCode;
  return (
    <TableCell className="p-0 text-foreground">
      <button
        type="button"
        className={`flex min-h-11 pointer-coarse:min-h-11 w-full max-w-full items-center justify-between gap-2 ${indent ? 'pl-5 pr-3' : 'px-3'} py-2 text-left text-foreground transition-colors motion-reduce:transition-none hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50`}
        aria-haspopup="dialog"
        aria-expanded={isExpanded}
        aria-controls={isExpanded ? drilldownSheetId : undefined}
        aria-label={t('statements.drilldownLineAria', { label })}
        data-testid={`intl-statement-row-${statement}-${lineCode}`}
        onClick={(event) => onLineClick({ statement, lineCode, lineLabel: label }, event.currentTarget)}
      >
        <span className="min-w-0 break-words">{label}</span>
      </button>
    </TableCell>
  );
}

function BalanceStatusBadge({
  balanced,
  diff,
  currency,
  locale,
  testId,
}: {
  balanced: boolean;
  diff: string;
  currency: string;
  locale: 'vi' | 'en';
  testId: string;
}) {
  const t = useTranslations('globalBooks');
  if (balanced) {
    return (
      <Badge variant="success" data-testid={testId}>
        {t('statements.balanced')}
      </Badge>
    );
  }
  return (
    <Badge variant="warning" data-testid={testId}>
      {t('statements.outOfBalance', { diff: formatMoney(diff, locale, currency) })}
    </Badge>
  );
}

function UnmappedAlert({
  unmapped,
  currency,
  locale,
}: {
  unmapped: readonly IntlUnmappedRowOut[];
  currency: string;
  locale: 'vi' | 'en';
}) {
  const t = useTranslations('globalBooks');
  if (unmapped.length === 0) return null;
  return (
    <Alert className="border-warning/30 bg-warning/10 text-warning" role="note" data-testid="intl-statements-unmapped">
      <p className="font-medium">{t('statements.unmappedTitle')}</p>
      <ul className="mt-1 space-y-0.5 text-sm">
        {unmapped.map((u, idx) => (
          <li key={`${idx}-${u.accountCode}`}>
            <span className="font-mono">{u.accountCode}</span>{' '}
            {[u.accountName, u.partyName].filter(Boolean).join(', ')}:{' '}
            <MoneyText>{formatMoney(u.amount, locale, currency)}</MoneyText>
          </li>
        ))}
      </ul>
    </Alert>
  );
}

function SectionRows({
  section,
  totalKey,
  includeTotal = true,
  currency,
  locale,
  isEn,
  statement,
  comparisons = [],
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  section: IntlReportSectionOut;
  totalKey?: string | undefined;
  includeTotal?: boolean | undefined;
  currency: string;
  locale: 'vi' | 'en';
  isEn: boolean;
  statement?: 'b01' | 'b02' | 'b03' | undefined;
  comparisons?: readonly IntlPanelComparisonColumn[] | undefined;
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('globalBooks');
  const sectionLabel = isEn ? section.labelEn : section.labelVi;
  const sectionTotalLabel = t('statements.sectionTotal', { section: sectionLabel });
  const sectionTotalCode = totalKey ?? `${section.key}_total`;
  const drillStatement = statement === 'b01' || statement === 'b02' ? statement : undefined;
  const varianceStatement = statement ?? 'b01';
  return (
    <Fragment>
      <TableRow className="bg-muted/40 font-semibold">
        <TableCell className="text-foreground">{sectionLabel}</TableCell>
        <TableCell />
        <TableCell />
        {comparisons.map((col) => (
          <Fragment key={col.key}>
            <TableCell />
            <TableCell />
            <TableCell />
          </Fragment>
        ))}
      </TableRow>
      {section.lines.map((line) => (
        <TableRow key={`${section.key}:${line.key}`} className={line.total ? `font-medium ${TOTAL_RULE}` : ''}>
          <DrilldownLineCell
            label={isEn ? line.labelEn : line.labelVi}
            statement={drillStatement}
            lineCode={line.key}
            indent
            activeLineCode={activeLineCode}
            drilldownSheetId={drilldownSheetId}
            onLineClick={onLineClick}
          />
          <TableCell className="font-mono text-xs text-muted-foreground">
            {line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : ''}
          </TableCell>
          <TableCell className={NUM}>
            <MoneyText>{formatMoney(line.amount, locale, currency)}</MoneyText>
          </TableCell>
          <ComparisonCells
            statement={varianceStatement}
            lineCode={line.key}
            amount={line.amount}
            currency={currency}
            locale={locale}
            comparisons={comparisons}
          />
        </TableRow>
      ))}
      {includeTotal ? (
        <TableRow className={`font-medium ${TOTAL_RULE}`}>
          <DrilldownLineCell
            label={sectionTotalLabel}
            statement={drillStatement}
            lineCode={sectionTotalCode}
            activeLineCode={activeLineCode}
            drilldownSheetId={drilldownSheetId}
            onLineClick={onLineClick}
          />
          <TableCell />
          <TableCell className={NUM}>
            <MoneyText>{formatMoney(section.total, locale, currency)}</MoneyText>
          </TableCell>
          <ComparisonCells
            statement={varianceStatement}
            lineCode={sectionTotalCode}
            amount={section.total}
            currency={currency}
            locale={locale}
            comparisons={comparisons}
          />
        </TableRow>
      ) : null}
    </Fragment>
  );
}

function InternationalBalanceSheetSection({
  bs,
  asOf,
  locale,
  isEn,
  comparisons,
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  bs: InternationalBalanceSheetOut;
  asOf: string;
  locale: 'vi' | 'en';
  isEn: boolean;
  comparisons: readonly IntlPanelComparisonColumn[];
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('globalBooks');
  const f = useFormat();
  const title = isEn ? bs.titleEn : bs.titleVi;
  const pickLabel = (pair: { en: string; vi: string }) => (isEn ? pair.en : pair.vi);
  const head = [
    t('statements.columns.lineItem'),
    t('statements.columns.accounts'),
    t('statements.columns.amount', { currency: bs.currency }),
    ...comparisons.flatMap((c) => [c.head, c.deltaAmountHead, c.deltaPctHead]),
  ];
  const numeric = [2, ...comparisons.flatMap((_, i) => [3 + i * 3, 4 + i * 3, 5 + i * 3])];

  return (
    <section className="space-y-3" aria-label={title} data-testid="intl-balance-sheet">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          <p className="text-xs text-subtle-foreground">{t('statements.asOf', { date: f.date(asOf) })}</p>
          {onLineClick ? <p className="text-xs text-subtle-foreground">{t('statements.clickLineHint')}</p> : null}
        </div>
        <BalanceStatusBadge
          balanced={bs.balanced}
          diff={bs.diff}
          currency={bs.currency}
          locale={locale}
          testId="intl-bs-balance-badge"
        />
      </div>

      <UnmappedAlert unmapped={bs.unmapped} currency={bs.currency} locale={locale} />
      <ComparisonWarnings comparisons={comparisons} />

      <DataTable scrollFade stickyFirstCol numeric={numeric} head={head}>
        <SectionRows
          section={bs.currentAssets}
          totalKey="current_assets_total"
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
          comparisons={comparisons}
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <SectionRows
          section={bs.nonCurrentAssets}
          totalKey="non_current_assets_total"
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
          comparisons={comparisons}
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <TableRow className={`font-semibold ${TOTAL_RULE}`}>
          <DrilldownLineCell
            label={pickLabel(bs.totalLabels.totalAssets)}
            statement="b01"
            lineCode="total_assets"
            activeLineCode={activeLineCode}
            drilldownSheetId={drilldownSheetId}
            onLineClick={onLineClick}
          />
          <TableCell />
          <TableCell className={NUM}>
            <MoneyText>{formatMoney(bs.totalAssets, locale, bs.currency)}</MoneyText>
          </TableCell>
          <ComparisonCells
            statement="b01"
            lineCode="total_assets"
            amount={bs.totalAssets}
            currency={bs.currency}
            locale={locale}
            comparisons={comparisons}
          />
        </TableRow>

        <SectionRows
          section={bs.currentLiabilities}
          totalKey="current_liabilities_total"
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
          comparisons={comparisons}
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <SectionRows
          section={bs.nonCurrentLiabilities}
          totalKey="non_current_liabilities_total"
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
          comparisons={comparisons}
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <TableRow className={`font-semibold ${TOTAL_RULE}`}>
          <DrilldownLineCell
            label={pickLabel(bs.totalLabels.totalLiabilities)}
            statement="b01"
            lineCode="total_liabilities"
            activeLineCode={activeLineCode}
            drilldownSheetId={drilldownSheetId}
            onLineClick={onLineClick}
          />
          <TableCell />
          <TableCell className={NUM}>
            <MoneyText>{formatMoney(bs.totalLiabilities, locale, bs.currency)}</MoneyText>
          </TableCell>
          <ComparisonCells
            statement="b01"
            lineCode="total_liabilities"
            amount={bs.totalLiabilities}
            currency={bs.currency}
            locale={locale}
            comparisons={comparisons}
          />
        </TableRow>

        <SectionRows
          section={bs.equity}
          totalKey="total_equity"
          includeTotal={false}
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
          comparisons={comparisons}
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <TableRow className={`font-semibold ${TOTAL_RULE}`}>
          <DrilldownLineCell
            label={pickLabel(bs.totalLabels.totalEquity)}
            statement="b01"
            lineCode="total_equity"
            activeLineCode={activeLineCode}
            drilldownSheetId={drilldownSheetId}
            onLineClick={onLineClick}
          />
          <TableCell />
          <TableCell className={NUM}>
            <MoneyText>{formatMoney(bs.totalEquity, locale, bs.currency)}</MoneyText>
          </TableCell>
          <ComparisonCells
            statement="b01"
            lineCode="total_equity"
            amount={bs.totalEquity}
            currency={bs.currency}
            locale={locale}
            comparisons={comparisons}
          />
        </TableRow>
        <TableRow className={`font-semibold ${TOTAL_RULE}`}>
          <DrilldownLineCell
            label={pickLabel(bs.totalLabels.totalLiabilitiesAndEquity)}
            statement="b01"
            lineCode="total_liabilities_and_equity"
            activeLineCode={activeLineCode}
            drilldownSheetId={drilldownSheetId}
            onLineClick={onLineClick}
          />
          <TableCell />
          <TableCell className={NUM}>
            <MoneyText>{formatMoney(bs.totalLiabilitiesAndEquity, locale, bs.currency)}</MoneyText>
          </TableCell>
          <ComparisonCells
            statement="b01"
            lineCode="total_liabilities_and_equity"
            amount={bs.totalLiabilitiesAndEquity}
            currency={bs.currency}
            locale={locale}
            comparisons={comparisons}
          />
        </TableRow>
      </DataTable>
    </section>
  );
}

function InternationalIncomeStatementSection({
  incomeStatement,
  from,
  to,
  locale,
  isEn,
  comparisons,
  control,
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  incomeStatement: InternationalIncomeStatementOut;
  from: string;
  to: string;
  locale: 'vi' | 'en';
  isEn: boolean;
  comparisons: readonly IntlPanelComparisonColumn[];
  control?: ReactNode;
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('globalBooks');
  const f = useFormat();
  const title = isEn ? incomeStatement.titleEn : incomeStatement.titleVi;
  const head = [
    t('statements.columns.lineItem'),
    t('statements.columns.accounts'),
    t('statements.columns.amount', { currency: incomeStatement.currency }),
    ...comparisons.flatMap((c) => [c.head, c.deltaAmountHead, c.deltaPctHead]),
  ];
  const numeric = [2, ...comparisons.flatMap((_, i) => [3 + i * 3, 4 + i * 3, 5 + i * 3])];

  return (
    <section className="space-y-3" aria-label={title} data-testid="intl-income-statement">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          <p className="text-xs text-subtle-foreground">
            {t('statements.periodRange', { from: f.date(from), to: f.date(to) })}
          </p>
          {onLineClick ? <p className="text-xs text-subtle-foreground">{t('statements.clickLineHint')}</p> : null}
        </div>
        {control}
      </div>

      <UnmappedAlert unmapped={incomeStatement.unmapped} currency={incomeStatement.currency} locale={locale} />
      <ComparisonWarnings comparisons={comparisons} />

      <DataTable scrollFade stickyFirstCol numeric={numeric} head={head}>
        {incomeStatement.lines.map((line) => (
          <TableRow key={line.key} className={line.total ? `font-semibold ${TOTAL_RULE}` : ''}>
            <DrilldownLineCell
              label={isEn ? line.labelEn : line.labelVi}
              statement="b02"
              lineCode={line.key}
              activeLineCode={activeLineCode}
              drilldownSheetId={drilldownSheetId}
              onLineClick={onLineClick}
            />
            <TableCell className="font-mono text-xs text-muted-foreground">
              {line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : ''}
            </TableCell>
            <TableCell className={NUM}>
              <MoneyText>{formatMoney(line.amount, locale, incomeStatement.currency)}</MoneyText>
            </TableCell>
            <ComparisonCells
              statement="b02"
              lineCode={line.key}
              amount={line.amount}
              currency={incomeStatement.currency}
              locale={locale}
              comparisons={comparisons}
            />
          </TableRow>
        ))}
      </DataTable>
    </section>
  );
}

function InternationalCashFlowSection({
  cashFlow,
  from,
  to,
  locale,
  isEn,
  comparisons,
}: {
  cashFlow: InternationalCashFlowDirectOut;
  from: string;
  to: string;
  locale: 'vi' | 'en';
  isEn: boolean;
  comparisons: readonly IntlPanelComparisonColumn[];
}) {
  const t = useTranslations('globalBooks');
  const f = useFormat();
  const title = isEn ? cashFlow.titleEn : cashFlow.titleVi;
  const head = [
    t('statements.columns.lineItem'),
    t('statements.columns.accounts'),
    t('statements.columns.amount', { currency: cashFlow.currency }),
    ...comparisons.flatMap((c) => [c.head, c.deltaAmountHead, c.deltaPctHead]),
  ];
  const numeric = [2, ...comparisons.flatMap((_, i) => [3 + i * 3, 4 + i * 3, 5 + i * 3])];

  return (
    <section className="space-y-3" aria-label={title} data-testid="intl-cash-flow">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          <p className="text-xs text-subtle-foreground">
            {t('statements.periodRange', { from: f.date(from), to: f.date(to) })}
          </p>
        </div>
        <BalanceStatusBadge
          balanced={cashFlow.balanced}
          diff={cashFlow.diff}
          currency={cashFlow.currency}
          locale={locale}
          testId="intl-cf-balance-badge"
        />
      </div>

      <DataTable scrollFade stickyFirstCol numeric={numeric} head={head}>
        <SectionRows
          section={cashFlow.operating}
          totalKey="operating_total"
          currency={cashFlow.currency}
          locale={locale}
          isEn={isEn}
          statement="b03"
          comparisons={comparisons}
        />
        <SectionRows
          section={cashFlow.investing}
          totalKey="investing_total"
          currency={cashFlow.currency}
          locale={locale}
          isEn={isEn}
          statement="b03"
          comparisons={comparisons}
        />
        <SectionRows
          section={cashFlow.financing}
          totalKey="financing_total"
          currency={cashFlow.currency}
          locale={locale}
          isEn={isEn}
          statement="b03"
          comparisons={comparisons}
        />
        {cashFlow.summaryLines.map((line) => (
          <TableRow key={line.key} className={line.total ? `font-semibold ${TOTAL_RULE}` : ''}>
            <TableCell className="text-foreground">{isEn ? line.labelEn : line.labelVi}</TableCell>
            <TableCell className="font-mono text-xs text-muted-foreground">
              {line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : ''}
            </TableCell>
            <TableCell className={NUM}>
              <MoneyText>{formatMoney(line.amount, locale, cashFlow.currency)}</MoneyText>
            </TableCell>
            <ComparisonCells
              statement="b03"
              lineCode={line.key}
              amount={line.amount}
              currency={cashFlow.currency}
              locale={locale}
              comparisons={comparisons}
            />
          </TableRow>
        ))}
      </DataTable>
    </section>
  );
}

function ratioHintKey(key: IntlRatioKey): 'marginBasis' | 'liquidityBasis' | 'workingCapitalBasis' | 'leverageBasis' {
  if (key === 'current_ratio') return 'liquidityBasis';
  if (key === 'net_working_capital') return 'workingCapitalBasis';
  if (key === 'debt_to_equity') return 'leverageBasis';
  return 'marginBasis';
}

function ratioValueToneClass(item: IntlFinancialRatioItem): string {
  if (item.value === null) return 'text-muted-foreground';
  if (item.sign === 'negative') return 'text-destructive';
  return 'text-foreground';
}

function InternationalStatementsRatioStrip({
  international,
  locale,
  standardLabel,
}: {
  international: InternationalStatementsPayload;
  locale: 'vi' | 'en';
  standardLabel: string;
}) {
  const t = useTranslations('globalBooks');
  const headingId = useId();
  const ratios = useMemo(() => computeInternationalFinancialRatios(international), [international]);

  return (
    <section
      className="space-y-3"
      aria-labelledby={headingId}
      data-testid="intl-statements-ratio-strip"
    >
      <div className="space-y-0.5">
        <h2 id={headingId} className="text-base font-semibold text-foreground">
          {t('statements.ratios.title')}
        </h2>
        <p className="text-xs text-subtle-foreground">
          {t('statements.ratios.subtitle', {
            standard: standardLabel,
            currency: ratios.currency,
          })}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {ratios.items.map((item) => {
          const metricLabel = t(`statements.ratios.items.${item.key}.label`);
          const formulaText = t(`statements.ratios.items.${item.key}.formula`);
          const infoText =
            item.key === 'net_working_capital'
              ? t('statements.ratios.items.net_working_capital.formulaInfo', { currency: ratios.currency })
              : t(`statements.ratios.items.${item.key}.formulaInfo`);
          const formattedValue =
            item.value === null
              ? t('statements.ratios.unavailable')
              : item.kind === 'percent'
                ? formatIntlRatioPercent(item.value, locale)
                : item.kind === 'multiple'
                  ? formatIntlRatioMultiple(item.value, locale)
                  : formatMoney(item.value, locale, ratios.currency);
          const subtitleText = item.unavailableReason
            ? t(`statements.ratios.unavailableReasons.${item.unavailableReason}`)
            : t(`statements.ratios.hints.${ratioHintKey(item.key)}`);

          return (
            <Card
              key={item.key}
              className="flex flex-col justify-between gap-2 p-4"
              data-testid={`intl-ratio-card-${item.key}`}
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{metricLabel}</span>
                <InfoPopover
                  label={t('statements.ratios.infoAria', { metric: metricLabel })}
                  title={metricLabel}
                >
                  <p>{infoText}</p>
                  <p className="mt-1 font-mono text-xs text-foreground">{formulaText}</p>
                </InfoPopover>
              </div>
              <p
                className={cn('text-xl font-semibold tabular-nums', ratioValueToneClass(item))}
                data-testid={`intl-ratio-value-${item.key}`}
              >
                {item.kind === 'currency' && item.value !== null ? (
                  <MoneyText>{formattedValue}</MoneyText>
                ) : (
                  formattedValue
                )}
              </p>
              <p className="text-xs text-subtle-foreground">{subtitleText}</p>
            </Card>
          );
        })}
      </div>
    </section>
  );
}

export function InternationalStatementsPanel({
  international,
  period,
  slug,
  orgName,
  legalEntityId,
  orgMatchesSlug = true,
  mixedCharts = false,
  comparison,
  cashFlowLastYear,
  variance,
  compareMode: controlledCompareMode,
  onCompareModeChange,
  onExportExcel,
  isExportingExcel = false,
  exportExcelError = null,
  activeDrilldown,
  drilldownSheetId,
  onLineClick,
}: InternationalStatementsPanelProps) {
  const t = useTranslations('globalBooks');
  const f = useFormat();
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const isEn = locale === 'en';
  const standardMeta = ACCOUNTING_STANDARD_META[international.regime];
  const { balanceSheet, incomeStatement, cashFlow } = international;
  const [pdfFallbackNotice, setPdfFallbackNotice] = useState(false);
  const [csvExportError, setCsvExportError] = useState<string | null>(null);
  const [uncontrolledCompareMode, setUncontrolledCompareMode] = useState<InternationalCompareMode>('both');

  useEffect(() => {
    setPdfFallbackNotice(false);
    setCsvExportError(null);
    setUncontrolledCompareMode('both');
  }, [slug, legalEntityId, international.regime, period.period, orgMatchesSlug]);

  const activeCompareMode = controlledCompareMode ?? uncontrolledCompareMode;
  const setCompareMode = (next: InternationalCompareMode) => {
    if (onCompareModeChange) onCompareModeChange(next);
    else setUncontrolledCompareMode(next);
  };

  const isYear = period.kind === 'year';

  const bsComparisons: IntlPanelComparisonColumn[] = comparison?.startOfYear
    ? [
        {
          key: 'startOfYear',
          head: t('statements.columns.startOfYear', { date: f.date(comparison.startOfYear.asOf) }),
          deltaAmountHead: t('statements.columns.deltaAmount', { currency: balanceSheet.currency }),
          deltaPctHead: t('statements.columns.deltaPct'),
          amounts: comparison.startOfYear.amounts,
          variance: variance?.b01StartOfYear,
          balanced: comparison.startOfYear.balanced,
          unmapped: comparison.startOfYear.unmapped,
        },
      ]
    : [];

  const hasBothIsComparisons = Boolean(comparison?.previous && comparison?.lastYear);
  const showPrevious =
    Boolean(comparison?.previous) && (activeCompareMode === 'both' || activeCompareMode === 'previous' || !comparison?.lastYear);
  const showLastYear =
    Boolean(comparison?.lastYear) && (activeCompareMode === 'both' || activeCompareMode === 'last_year' || !comparison?.previous);
  const useSuffixedIsDeltas = showPrevious && showLastYear;

  const isComparisons: IntlPanelComparisonColumn[] = [
    ...(showPrevious && comparison?.previous
      ? [
          {
            key: 'previous' as const,
            head: t('statements.columns.priorPeriod', { period: comparison.previous.period }),
            deltaAmountHead: t(
              useSuffixedIsDeltas ? 'statements.columns.deltaAmountPoP' : 'statements.columns.deltaAmount',
              { currency: incomeStatement.currency },
            ),
            deltaPctHead: t(
              useSuffixedIsDeltas ? 'statements.columns.deltaPctPoP' : 'statements.columns.deltaPct',
            ),
            amounts: comparison.previous.amounts,
            variance: variance?.b02Previous,
            unmapped: comparison.previous.unmapped,
          },
        ]
      : []),
    ...(showLastYear && comparison?.lastYear
      ? [
          {
            key: 'lastYear' as const,
            head: t(isYear ? 'statements.columns.priorYear' : 'statements.columns.priorYearPeriod', {
              period: comparison.lastYear.period,
            }),
            deltaAmountHead: t(
              useSuffixedIsDeltas ? 'statements.columns.deltaAmountYoY' : 'statements.columns.deltaAmount',
              { currency: incomeStatement.currency },
            ),
            deltaPctHead: t(
              useSuffixedIsDeltas ? 'statements.columns.deltaPctYoY' : 'statements.columns.deltaPct',
            ),
            amounts: comparison.lastYear.amounts,
            variance: variance?.b02LastYear,
            unmapped: comparison.lastYear.unmapped,
          },
        ]
      : []),
  ];

  const cfComparisons: IntlPanelComparisonColumn[] =
    cashFlow && cashFlowLastYear
      ? [
          {
            key: 'lastYear',
            head: t(isYear ? 'statements.columns.priorYear' : 'statements.columns.priorYearPeriod', {
              period: cashFlowLastYear.period,
            }),
            deltaAmountHead: t('statements.columns.deltaAmount', { currency: cashFlow.currency }),
            deltaPctHead: t('statements.columns.deltaPct'),
            amounts: cashFlowLastYear.amounts,
            variance: variance?.b03LastYear,
            unmapped: 0,
          },
        ]
      : [];

  const commentaryB02Period =
    variance?.topMovers.b02Basis === 'previous'
      ? (comparison?.previous?.period ?? null)
      : variance?.topMovers.b02Basis === 'lastYear'
        ? (comparison?.lastYear?.period ?? null)
        : null;

  const handleExportPdf = () => {
    if (!orgMatchesSlug) return;
    const rawHrefs =
      typeof document !== 'undefined'
        ? Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]')).map((el) => el.href)
        : [];
    const stylesheetHrefs = sameOriginStylesheetHrefs(
      rawHrefs,
      typeof window !== 'undefined' ? window.location.origin : null,
    );
    const html = buildInternationalStatementsPrintHtml({
      international,
      period,
      orgName,
      mixedCharts,
      comparison,
      cashFlowLastYear,
      variance,
      locale,
      printHint: t('statements.pdfPrintHint'),
      stylesheetHrefs,
    });
    const filename = internationalStatementsPrintFilename(
      international.regime,
      period.period ?? `${period.from}-${period.to}`,
      orgName,
    );
    const opened = openPrintableInternationalStatements(html, filename);
    setPdfFallbackNotice(!opened);
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug) return;
    setCsvExportError(null);
    try {
      const periodLabel = period.period ?? `${period.from} - ${period.to}`;
      const csv = buildInternationalStatementsCsv({
        international,
        period,
        orgName,
        mixedCharts,
        comparison,
        cashFlowLastYear,
        variance,
        compareMode: activeCompareMode,
        locale,
        labels: {
          headers: {
            statement: t('statements.csv.headers.statement'),
            section: t('statements.csv.headers.section'),
            lineCode: t('statements.csv.headers.lineCode'),
            lineItem: t('statements.csv.headers.lineItem'),
            accounts: t('statements.csv.headers.accounts'),
            unit: t('statements.csv.headers.unit'),
            currentPeriod: t('statements.csv.headers.currentPeriod', { period: periodLabel }),
            priorPeriodLabel: t('statements.csv.headers.priorPeriodLabel'),
            priorAmount: t('statements.csv.headers.priorAmount'),
            varianceAmount: t('statements.csv.headers.varianceAmount'),
            variancePct: t('statements.csv.headers.variancePct'),
            secondaryPeriodLabel: t('statements.csv.headers.secondaryPeriodLabel'),
            secondaryPriorAmount: t('statements.csv.headers.secondaryPriorAmount'),
            secondaryVarianceAmount: t('statements.csv.headers.secondaryVarianceAmount'),
            secondaryVariancePct: t('statements.csv.headers.secondaryVariancePct'),
            notes: t('statements.csv.headers.notes'),
          },
          sections: {
            totals: t('statements.csv.sections.totals'),
            summary: t('statements.csv.sections.summary'),
            ratiosStatement: t('statements.csv.sections.ratiosStatement'),
            ratiosSection: t('statements.csv.sections.ratiosSection'),
            unmapped: t('statements.csv.sections.unmapped'),
          },
          comparisonLabels: {
            startOfYear: comparison?.startOfYear
              ? t('statements.csv.comparisonLabels.startOfYear', { date: comparison.startOfYear.asOf })
              : '',
            priorPeriod: comparison?.previous
              ? t('statements.csv.comparisonLabels.priorPeriod', { period: comparison.previous.period })
              : '',
            priorYear: comparison?.lastYear
              ? t(isYear ? 'statements.columns.priorYear' : 'statements.columns.priorYearPeriod', {
                  period: comparison.lastYear.period,
                })
              : '',
            cashFlowPriorYear: cashFlowLastYear
              ? t(isYear ? 'statements.columns.priorYear' : 'statements.columns.priorYearPeriod', {
                  period: cashFlowLastYear.period,
                })
              : '',
          },
          ratioNames: {
            gross_margin: t('statements.ratios.items.gross_margin.label'),
            operating_margin: t('statements.ratios.items.operating_margin.label'),
            net_profit_margin: t('statements.ratios.items.net_profit_margin.label'),
            current_ratio: t('statements.ratios.items.current_ratio.label'),
            net_working_capital: t('statements.ratios.items.net_working_capital.label'),
            debt_to_equity: t('statements.ratios.items.debt_to_equity.label'),
          },
          ratioFormulas: {
            gross_margin: t('statements.ratios.items.gross_margin.formula'),
            operating_margin: t('statements.ratios.items.operating_margin.formula'),
            net_profit_margin: t('statements.ratios.items.net_profit_margin.formula'),
            current_ratio: t('statements.ratios.items.current_ratio.formula'),
            net_working_capital: t('statements.ratios.items.net_working_capital.formula'),
            debt_to_equity: t('statements.ratios.items.debt_to_equity.formula'),
          },
          unavailableLabel: t('statements.csv.notAvailable'),
          unavailableReasonLabels: {
            zero_denominator: t('statements.ratios.unavailableReasons.zero_denominator'),
            negative_denominator: t('statements.ratios.unavailableReasons.negative_denominator'),
            invalid_input: t('statements.ratios.unavailableReasons.invalid_input'),
          },
          balanceStatus: {
            balanced: t('statements.balanced'),
            outOfBalance: (formattedDiff) => t('statements.outOfBalance', { diff: formattedDiff }),
          },
          sectionTotal: (sectionLabel) => t('statements.sectionTotal', { section: sectionLabel }),
          metadata: {
            statement: t('statements.csv.metadata.statement'),
            section: t('statements.csv.metadata.section'),
            entity: t('statements.csv.metadata.entity'),
            standard: t('statements.csv.metadata.standard'),
            period: t('statements.csv.metadata.period'),
            currency: t('statements.csv.metadata.currency'),
            balanceSheetStatus: t('statements.csv.metadata.balanceSheetStatus'),
            cashFlowStatus: t('statements.csv.metadata.cashFlowStatus'),
            warningLabel: t('statements.csv.metadata.warningLabel'),
          },
          warnings: {
            mixedCharts: t('statements.csv.warnings.mixedCharts'),
            compareUnbalanced: (column) => t('statements.compareUnbalanced', { column }),
            compareUnmapped: (column, count) =>
              t('statements.compareUnmapped', { column, count: String(count) }),
          },
        },
      });
      const filename = internationalStatementsCsvFilename({
        regime: international.regime,
        period: period.period ?? `${period.from}-${period.to}`,
        orgSlug: slug,
        orgName,
      });
      const started = downloadInternationalStatementsCsv(filename, csv);
      if (!started) {
        setCsvExportError(t('statements.csv.exportError'));
      }
    } catch {
      setCsvExportError(t('statements.csv.exportError'));
    }
  };

  return (
    <div className="space-y-6" data-testid="international-statements-panel" data-regime={international.regime}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Alert className="max-w-3xl flex-1 border-warning/30 bg-warning/10 text-warning" role="note">
          {t('statements.draftNotice', { standard: standardMeta.displayLabel, currency: international.currency })}
        </Alert>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="brand" data-testid="intl-statements-regime-badge">
            {standardMeta.displayLabel}
          </Badge>
          <Badge variant="outline" className="font-mono" data-testid="intl-statements-currency-badge">
            {international.currency}
          </Badge>
          <div
            className="flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t('statements.exportActionsLabel')}
          >
            {onExportExcel && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={!orgMatchesSlug}
                loading={isExportingExcel}
                onClick={orgMatchesSlug ? onExportExcel : undefined}
                data-testid="intl-export-excel"
              >
                {t('statements.exportExcel')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={!orgMatchesSlug}
              aria-label={t('statements.csv.exportButtonAria', { standard: standardMeta.displayLabel })}
              onClick={handleExportCsv}
              data-testid="intl-export-csv"
            >
              {t('statements.csv.exportButton')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={!orgMatchesSlug}
              onClick={handleExportPdf}
              data-testid="intl-export-pdf"
            >
              {t('statements.exportPdf')}
            </Button>
          </div>
        </div>
      </div>
      {exportExcelError && <ErrorText>{exportExcelError}</ErrorText>}
      {csvExportError && (
        <div data-testid="intl-csv-export-error">
          <ErrorText>{csvExportError}</ErrorText>
        </div>
      )}
      {pdfFallbackNotice && (
        <Alert className="border-border bg-muted/40 text-foreground" role="status" data-testid="intl-pdf-fallback-notice">
          {t('statements.pdfFallbackNotice')}
        </Alert>
      )}

      {/* Deterministic Ly active-standard summary (100% AI-off, zero conversational buttons per DESIGN.md 1.1 / #1210). */}
      <ProposalSurface as="section" proposed={false} data-testid="intl-statements-context-summary">
        <CoworkerAttribution
          coworker="finance"
          title={t('statements.contextTitle')}
          titleAs="h2"
          badgeLabel={standardMeta.shortLabel}
          badgeVariant="secondary"
          source={t('statements.contextSource', {
            standard: standardMeta.displayLabel,
            currency: international.currency,
          })}
          tag="rule"
        />
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>
            {t('statements.contextTotalAssets', {
              amount: formatMoney(balanceSheet.totalAssets, locale, balanceSheet.currency),
            })}
          </li>
          <li>
            {t('statements.contextNetIncome', {
              amount: formatMoney(incomeStatement.netIncome, locale, incomeStatement.currency),
            })}
          </li>
          {cashFlow && (
            <li>
              {t('statements.contextCashChange', {
                amount: formatMoney(cashFlow.netChangeInCash, locale, cashFlow.currency),
              })}
            </li>
          )}
        </ul>
      </ProposalSurface>

      {orgMatchesSlug ? (
        <InternationalStatementsRatioStrip
          international={international}
          locale={locale}
          standardLabel={standardMeta.displayLabel}
        />
      ) : null}

      {variance !== undefined && period.period ? (
        <StatementVarianceCommentaryCard
          period={period.period}
          legalEntityId={legalEntityId}
          regime={international.regime}
          currency={international.currency}
          orgMatchesSlug={orgMatchesSlug}
          b01Balanced={balanceSheet.balanced}
          compareB02Period={commentaryB02Period}
          compareB01AsOf={comparison?.startOfYear?.asOf ?? null}
          variance={variance}
        />
      ) : null}

      <InternationalBalanceSheetSection
        bs={balanceSheet}
        asOf={period.to}
        locale={locale}
        isEn={isEn}
        comparisons={bsComparisons}
        activeLineCode={activeDrilldown?.statement === 'b01' ? activeDrilldown.lineCode : null}
        drilldownSheetId={drilldownSheetId}
        onLineClick={onLineClick}
      />
      <InternationalIncomeStatementSection
        incomeStatement={incomeStatement}
        from={period.from}
        to={period.to}
        locale={locale}
        isEn={isEn}
        comparisons={isComparisons}
        control={
          hasBothIsComparisons ? (
            <label className="block text-xs">
              <span className="text-subtle-foreground">{t('statements.compareWith')}</span>
              <NativeSelect
                aria-label={t('statements.compareWith')}
                className="mt-1 min-h-11 w-60 max-w-full"
                value={activeCompareMode}
                onChange={(e) => setCompareMode(e.target.value as InternationalCompareMode)}
                data-testid="intl-compare-select"
              >
                <NativeSelectOption value="both">{t('statements.compareBoth')}</NativeSelectOption>
                <NativeSelectOption value="previous">{t('statements.comparePrevious')}</NativeSelectOption>
                <NativeSelectOption value="last_year">{t('statements.compareLastYear')}</NativeSelectOption>
              </NativeSelect>
            </label>
          ) : null
        }
        activeLineCode={activeDrilldown?.statement === 'b02' ? activeDrilldown.lineCode : null}
        drilldownSheetId={drilldownSheetId}
        onLineClick={onLineClick}
      />
      {cashFlow && (
        <InternationalCashFlowSection
          cashFlow={cashFlow}
          from={period.from}
          to={period.to}
          locale={locale}
          isEn={isEn}
          comparisons={cfComparisons}
        />
      )}
    </div>
  );
}
