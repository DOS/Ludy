// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards Slice 5 (#11660, Refs #11253):
// Renders standard-specific bilingual International Financial Statements (US GAAP, UK GAAP, IFRS for SMEs):
// Balance Sheet / Statement of Financial Position, Income Statement / Profit and Loss Account / Statement
// of Profit or Loss, and Direct Cash Flow Statement in org baseCurrency with balanced/diff status badges
// and a deterministic Ly active-standard context card (100% AI-off, zero "Hoi Ly" buttons, zero HTKK XML).
import { Fragment, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  type InternationalBalanceSheetOut,
  type InternationalCashFlowDirectOut,
  type InternationalIncomeStatementOut,
  type InternationalStatementsPayload,
  type IntlReportSectionOut,
  type IntlUnmappedRowOut,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../../i18n/provider.tsx';
import { formatMoney } from '../../lib/format.ts';
import {
  buildInternationalStatementsPrintHtml,
  internationalStatementsPrintFilename,
  openPrintableInternationalStatements,
  sameOriginStylesheetHrefs,
} from '../../lib/intl-statements-print.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { DataTable, ErrorText, MoneyText, TOTAL_RULE } from '../ui.tsx';

const NUM = 'text-right tabular-nums';

export interface InternationalStatementLineClick {
  statement: 'b01' | 'b02';
  lineCode: string;
  lineLabel: string;
}

export interface InternationalStatementsPanelProps {
  international: InternationalStatementsPayload;
  period: { from: string; to: string; period?: string };
  orgName?: string | undefined;
  mixedCharts?: boolean | undefined;
  onExportExcel?: (() => void) | undefined;
  isExportingExcel?: boolean | undefined;
  exportExcelError?: string | null | undefined;
  activeDrilldown?: { statement: 'b01' | 'b02'; lineCode: string } | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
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
  currency,
  locale,
  isEn,
  statement,
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  section: IntlReportSectionOut;
  currency: string;
  locale: 'vi' | 'en';
  isEn: boolean;
  statement?: 'b01' | 'b02' | undefined;
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('globalBooks');
  const sectionLabel = isEn ? section.labelEn : section.labelVi;
  const sectionTotalLabel = t('statements.sectionTotal', { section: sectionLabel });
  const sectionTotalCode = `${section.key}_total`;
  return (
    <Fragment>
      <TableRow className="bg-muted/40 font-semibold">
        <TableCell className="text-foreground">{sectionLabel}</TableCell>
        <TableCell />
        <TableCell />
      </TableRow>
      {section.lines.map((line) => (
        <TableRow key={`${section.key}:${line.key}`} className={line.total ? `font-medium ${TOTAL_RULE}` : ''}>
          <DrilldownLineCell
            label={isEn ? line.labelEn : line.labelVi}
            statement={statement}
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
        </TableRow>
      ))}
      <TableRow className={`font-medium ${TOTAL_RULE}`}>
        <DrilldownLineCell
          label={sectionTotalLabel}
          statement={statement}
          lineCode={sectionTotalCode}
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <TableCell />
        <TableCell className={NUM}>
          <MoneyText>{formatMoney(section.total, locale, currency)}</MoneyText>
        </TableCell>
      </TableRow>
    </Fragment>
  );
}

function InternationalBalanceSheetSection({
  bs,
  asOf,
  locale,
  isEn,
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  bs: InternationalBalanceSheetOut;
  asOf: string;
  locale: 'vi' | 'en';
  isEn: boolean;
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('globalBooks');
  const f = useFormat();
  const title = isEn ? bs.titleEn : bs.titleVi;
  const pickLabel = (pair: { en: string; vi: string }) => (isEn ? pair.en : pair.vi);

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

      <DataTable
        scrollFade
        stickyFirstCol
        numeric={[2]}
        head={[t('statements.columns.lineItem'), t('statements.columns.accounts'), t('statements.columns.amount', { currency: bs.currency })]}
      >
        <SectionRows
          section={bs.currentAssets}
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <SectionRows
          section={bs.nonCurrentAssets}
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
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
        </TableRow>

        <SectionRows
          section={bs.currentLiabilities}
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
          activeLineCode={activeLineCode}
          drilldownSheetId={drilldownSheetId}
          onLineClick={onLineClick}
        />
        <SectionRows
          section={bs.nonCurrentLiabilities}
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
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
        </TableRow>

        <SectionRows
          section={bs.equity}
          currency={bs.currency}
          locale={locale}
          isEn={isEn}
          statement="b01"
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
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  incomeStatement: InternationalIncomeStatementOut;
  from: string;
  to: string;
  locale: 'vi' | 'en';
  isEn: boolean;
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: InternationalStatementLineClick, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('globalBooks');
  const f = useFormat();
  const title = isEn ? incomeStatement.titleEn : incomeStatement.titleVi;

  return (
    <section className="space-y-3" aria-label={title} data-testid="intl-income-statement">
      <div className="space-y-0.5">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        <p className="text-xs text-subtle-foreground">
          {t('statements.periodRange', { from: f.date(from), to: f.date(to) })}
        </p>
        {onLineClick ? <p className="text-xs text-subtle-foreground">{t('statements.clickLineHint')}</p> : null}
      </div>

      <UnmappedAlert unmapped={incomeStatement.unmapped} currency={incomeStatement.currency} locale={locale} />

      <DataTable
        scrollFade
        stickyFirstCol
        numeric={[2]}
        head={[
          t('statements.columns.lineItem'),
          t('statements.columns.accounts'),
          t('statements.columns.amount', { currency: incomeStatement.currency }),
        ]}
      >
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
}: {
  cashFlow: InternationalCashFlowDirectOut;
  from: string;
  to: string;
  locale: 'vi' | 'en';
  isEn: boolean;
}) {
  const t = useTranslations('globalBooks');
  const f = useFormat();
  const title = isEn ? cashFlow.titleEn : cashFlow.titleVi;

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

      <DataTable
        scrollFade
        stickyFirstCol
        numeric={[2]}
        head={[
          t('statements.columns.lineItem'),
          t('statements.columns.accounts'),
          t('statements.columns.amount', { currency: cashFlow.currency }),
        ]}
      >
        <SectionRows section={cashFlow.operating} currency={cashFlow.currency} locale={locale} isEn={isEn} />
        <SectionRows section={cashFlow.investing} currency={cashFlow.currency} locale={locale} isEn={isEn} />
        <SectionRows section={cashFlow.financing} currency={cashFlow.currency} locale={locale} isEn={isEn} />
        {cashFlow.summaryLines.map((line) => (
          <TableRow key={line.key} className={line.total ? `font-semibold ${TOTAL_RULE}` : ''}>
            <TableCell className="text-foreground">{isEn ? line.labelEn : line.labelVi}</TableCell>
            <TableCell className="font-mono text-xs text-muted-foreground">
              {line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : ''}
            </TableCell>
            <TableCell className={NUM}>
              <MoneyText>{formatMoney(line.amount, locale, cashFlow.currency)}</MoneyText>
            </TableCell>
          </TableRow>
        ))}
      </DataTable>
    </section>
  );
}

export function InternationalStatementsPanel({
  international,
  period,
  orgName,
  mixedCharts = false,
  onExportExcel,
  isExportingExcel = false,
  exportExcelError = null,
  activeDrilldown,
  drilldownSheetId,
  onLineClick,
}: InternationalStatementsPanelProps) {
  const t = useTranslations('globalBooks');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const isEn = locale === 'en';
  const standardMeta = ACCOUNTING_STANDARD_META[international.regime];
  const { balanceSheet, incomeStatement, cashFlow } = international;
  const [pdfFallbackNotice, setPdfFallbackNotice] = useState(false);

  const handleExportPdf = () => {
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
                loading={isExportingExcel}
                onClick={onExportExcel}
                data-testid="intl-export-excel"
              >
                {t('statements.exportExcel')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={handleExportPdf}
              data-testid="intl-export-pdf"
            >
              {t('statements.exportPdf')}
            </Button>
          </div>
        </div>
      </div>
      {exportExcelError && <ErrorText>{exportExcelError}</ErrorText>}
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

      <InternationalBalanceSheetSection
        bs={balanceSheet}
        asOf={period.to}
        locale={locale}
        isEn={isEn}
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
        />
      )}
    </div>
  );
}
