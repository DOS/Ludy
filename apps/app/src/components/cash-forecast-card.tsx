// SPDX-License-Identifier: AGPL-3.0-only
// The 30/60/90-day cash forecast of the Kế toán app (#4391, #10611), a card on the Tổng quan: the booked cash of the chosen legal entity, the lowest balance the next 90 days are expected to reach and its day,
// the 30-day cash-dip warning banner with deep-links to overdue AR reminders and AP supplier payment scheduling, the balance after 30, 60 and 90 days with what comes in and goes out, auto-projected recurring fixed
// expenses and monthly payroll/statutory insurance breakdowns, derived tax estimates (VAT/CIT/FCT), what the figures leave out (less of it once covered automatically or entered manually, #5326), and the dates
// they are estimated from. Every figure comes from the books (finance.cash_forecast, decided by code); the coworker's read-only note on the low point is hidden when AI is off, over budget, or refused.
// Nothing here is a promise or an advice: the card says it is a forecast. The daily balance is drawn as a line under the low point (cash-forecast-line.tsx, #6194).
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import {
  EXPENSE_BUDGET_CATEGORIES,
  TAX_OBLIGATIONS,
  isGlobalPack,
  type CashForecast,
  type CashForecastCashDipAlert,
  type CashForecastExplanation,
  type CashForecastPayrollEstimate,
  type CashForecastProjectInflowsSummary,
  type CashForecastRecurringArSummary,
  type CashForecastRecurringExpense,
  type CashForecastScheduledDisbursementSummary,
  type CashForecastSourceTag,
  type CashForecastSourceToggles,
  type CashForecastTroughWarning,
  type ExpenseBudgetCategory,
  type TaxObligation,
} from '@ludy/kernel-contract';
import { sum, toMoney } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { CashForecastItems } from './cash-forecast-items.tsx';
import { CashForecastLine } from './cash-forecast-line.tsx';
import { CashForecastScenarioPanel } from './cash-forecast-scenario-panel.tsx';
import { LoadError, MoneyText } from './ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import {
  baselineRunwayCsvFilename,
  buildCashForecastBaselineCsv,
  downloadCashForecastCsv,
  type BaselineRunwayCsvLabels,
} from '../lib/cash-forecast-csv.ts';
import {
  DEFAULT_SCENARIO_INPUTS,
  projectCashForecastScenario,
  type ScenarioInputs,
} from '../lib/cash-forecast-scenario.ts';
import { useProjectsAppEnabled } from '../lib/cross-app-modules.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';

const isNegative = (amount: string): boolean => amount.startsWith('-') && !/^-0(\.0+)?$/.test(amount);
const isObligation = (value: string): value is TaxObligation => (TAX_OBLIGATIONS as readonly string[]).includes(value);
const isExpenseCategory = (value: string): value is ExpenseBudgetCategory => (EXPENSE_BUDGET_CATEGORIES as readonly string[]).includes(value);
const isZero = (amount: string): boolean => /^-?0(\.0+)?$/.test(amount);

const WRAPPING_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left';
const DEEP_LINK_BUTTON_CLASS = 'h-auto min-h-11 max-w-full whitespace-normal py-2 text-left';
const RECURRING_PREVIEW_LIMIT = 6;
// Matches server `CASH_FORECAST_FAILED_KEEP_MS` (5 min) so transient AI failures (`busy`, `budget`, `failed`, or network error)
// can recover without causing redundant DB queries on unchanged 60s polls for `used`, `quiet`, or `off` states.
export const EXPLAIN_TRANSIENT_RETRY_MS = 5 * 60_000;

export function cashForecastExplainRetryMs(data: CashForecastExplanation | undefined, status: string): number | false {
  if (status === 'error') return EXPLAIN_TRANSIENT_RETRY_MS;
  const ai = data?.ai;
  if (ai === 'busy' || ai === 'budget' || ai === 'failed') return EXPLAIN_TRANSIENT_RETRY_MS;
  return false;
}

// Deterministic fingerprint of the forecast facts sent to `cashForecastFacts` (#10782): unchanged 60s polls keep the
// exact same queryKey on `financeCashForecast.explain`, avoiding redundant `finance.cash_forecast` DB executions.
export function cashForecastExplainFingerprint(data: CashForecast): string {
  return JSON.stringify({
    asOf: data.asOf,
    openingCash: data.openingCash,
    low: { date: data.low.date, balance: data.low.balance },
    checkpoints: data.checkpoints.map((c) => ({
      days: c.days,
      date: c.date,
      balance: c.balance,
      receipts: c.receipts,
      payments: c.payments,
    })),
    topItems: data.topItems.map((i) => ({
      kind: i.kind,
      date: i.date,
      amount: i.amount,
      ...(i.estimated !== undefined ? { estimated: i.estimated } : {}),
    })),
    overdueReceiptsNotCounted: data.overdueReceiptsNotCounted,
    unlinkedReceivablesNotCounted: data.unlinkedReceivablesNotCounted,
    notIncluded: data.notIncluded,
    cashDipAlert: data.cashDipAlert
      ? {
          date: data.cashDipAlert.date,
          shortfall: data.cashDipAlert.shortfall,
          obligations: {
            payroll: data.cashDipAlert.obligations.payroll,
            tax: data.cashDipAlert.obligations.tax,
            total: data.cashDipAlert.obligations.total,
          },
        }
      : null,
    truncated: data.truncated,
  });
}

// The coworker's note: nothing at all unless it came back used. `version` is the deterministic fingerprint of the
// forecast facts on screen: the note is asked again only when those figures change (or after 5 min on a transient AI error), never on unchanged 60s polls.
function Explanation({
  legalEntityId,
  version,
  includeTaxEstimates,
  includeProjectInflows,
  sourceToggles,
  enabled = true,
}: {
  legalEntityId: string;
  version: string;
  includeTaxEstimates: boolean;
  includeProjectInflows?: boolean | undefined;
  sourceToggles?: CashForecastSourceToggles | undefined;
  enabled?: boolean | undefined;
}) {
  const t = useTranslations('financeCashForecast');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeCashForecast.explain.queryOptions({
    input: {
      legalEntityId,
      lang,
      includeTaxEstimates,
      ...(includeProjectInflows ? { includeProjectInflows: true } : {}),
      ...(sourceToggles && !sourceToggles.openArAp ? { includeOpenArAp: false } : {}),
      ...(sourceToggles && !sourceToggles.recurringAr ? { includeRecurringAr: false } : {}),
      ...(sourceToggles && !sourceToggles.scheduledDisbursements ? { includeScheduledDisbursements: false } : {}),
      ...(sourceToggles && !sourceToggles.manual ? { includeManualItems: false } : {}),
    },
  });
  const explain = useQuery({
    ...base,
    queryKey: [...base.queryKey, version],
    enabled,
    staleTime: (q) => cashForecastExplainRetryMs(q.state.data, q.state.status) || Infinity,
    refetchInterval: (q) => cashForecastExplainRetryMs(q.state.data, q.state.status),
    retry: false,
  });
  if (explain.data?.ai !== 'used' || !explain.data.text) return null;
  return (
    <div className="mt-4 rounded-md bg-muted p-3" data-testid="cash-forecast-explanation">
      <p className="text-xs font-medium text-muted-foreground">{t('explain.title')}</p>
      <p className="mt-1 text-sm text-foreground">{explain.data.text}</p>
      <p className="mt-2 text-xs text-subtle-foreground">{t('explain.note')}</p>
    </div>
  );
}

// Toggleable source pills bar (#13049): lets the user switch Open AR/AP, Recurring Customer Invoices,
// Scheduled Tingee Disbursements, and Manual Items on or off with >=44px (min-h-11) touch targets.
function SourcePillsBar({
  toggles,
  recurringArCount,
  scheduledDisbursementCount,
  onToggleSource,
}: {
  toggles: CashForecastSourceToggles;
  recurringArCount: number;
  scheduledDisbursementCount: number;
  onToggleSource?: ((source: CashForecastSourceTag) => void) | undefined;
}) {
  const t = useTranslations('financeCashForecast');
  const pills: Array<{ tag: CashForecastSourceTag; active: boolean; count?: number }> = [
    { tag: 'open_ar_ap', active: toggles.openArAp },
    { tag: 'recurring_ar', active: toggles.recurringAr, count: recurringArCount },
    { tag: 'scheduled_disbursement', active: toggles.scheduledDisbursements, count: scheduledDisbursementCount },
    { tag: 'manual', active: toggles.manual },
  ];
  return (
    <div
      role="group"
      aria-label={t('sources.groupAria')}
      className="mt-3 flex flex-wrap items-center gap-2"
      data-testid="cash-forecast-source-pills"
    >
      <span className="text-xs font-medium text-muted-foreground">{t('sources.label')}</span>
      {pills.map((pill) => (
        <button
          key={pill.tag}
          type="button"
          aria-pressed={pill.active}
          disabled={!onToggleSource}
          onClick={() => onToggleSource?.(pill.tag)}
          className={
            pill.active
              ? 'inline-flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-primary bg-primary/10 px-3 py-2 text-left text-xs font-medium text-primary break-words hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60'
              : 'inline-flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground break-words hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60'
          }
          data-testid={`cash-forecast-source-pill-${pill.tag}`}
        >
          <span className="min-w-0 break-words">{t(`sources.${pill.tag}`)}</span>
          {pill.count !== undefined && pill.count > 0 && (
            <span className="shrink-0 rounded-full bg-background/80 px-1.5 py-0.5 text-xs font-semibold tabular-nums text-foreground">
              {pill.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

// Deterministic 90-day low-cash trough warning banner (#13049): works 100% with AI off, highlights the
// trough date, projected balance, shortfall (when below zero), and primary outflow driver source tag.
function TroughWarningBanner({
  warning,
  currency,
}: {
  warning: CashForecastTroughWarning;
  currency: string;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  if (warning.severity === 'healthy') return null;
  const isCritical = warning.severity === 'critical';
  return (
    <div
      role={isCritical ? 'alert' : 'status'}
      className={
        isCritical
          ? 'mt-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm'
          : 'mt-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm'
      }
      data-testid="cash-forecast-trough-warning"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ProjectIcon
          name="alertTriangle"
          className={isCritical ? 'size-4 shrink-0 text-destructive' : 'size-4 shrink-0 text-warning'}
        />
        <h3 className={isCritical ? 'min-w-0 font-semibold text-destructive' : 'min-w-0 font-semibold text-foreground'}>
          {t(isCritical ? 'troughWarning.criticalTitle' : 'troughWarning.warningTitle')}
        </h3>
        <Badge
          variant={isCritical ? 'destructive' : 'warning'}
          className={WRAPPING_BADGE_CLASS}
          data-testid="cash-forecast-trough-badge"
        >
          {t(isCritical ? 'troughWarning.criticalBadge' : 'troughWarning.warningBadge')}
        </Badge>
      </div>
      <p className="mt-1.5 break-words text-sm text-foreground tabular-nums" data-testid="cash-forecast-trough-summary">
        {isCritical
          ? t('troughWarning.criticalSummary', {
              balance: f.money(warning.projectedBalance, currency),
              date: f.date(warning.date),
              shortfall: f.money(warning.shortfall, currency),
            })
          : t('troughWarning.warningSummary', {
              balance: f.money(warning.projectedBalance, currency),
              date: f.date(warning.date),
            })}
      </p>
      {warning.primaryOutflowSource && (
        <p className="mt-1 break-words text-xs text-muted-foreground" data-testid="cash-forecast-trough-driver">
          {t('troughWarning.driverLine', { source: t(`sources.${warning.primaryOutflowSource}`) })}
        </p>
      )}
    </div>
  );
}

// Projected 90-day inflows from active recurring customer invoice templates (#13049). Hidden when empty or toggled off.
function RecurringArSection({
  summary,
  enabled,
  currency,
}: {
  summary: CashForecastRecurringArSummary | undefined;
  enabled: boolean;
  currency: string;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  if (!enabled || !summary || summary.items.length === 0) return null;
  return (
    <div className="mt-4 rounded-md border p-3" data-testid="cash-forecast-recurring-ar">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-xs font-medium text-foreground">{t('recurringAr.title')}</h3>
          <Badge variant="secondary" className={WRAPPING_BADGE_CLASS}>
            {t('recurringAr.badge')}
          </Badge>
        </div>
        <MoneyText className="text-xs font-semibold tabular-nums text-foreground" data-testid="cash-forecast-recurring-ar-total">
          {f.money(summary.total90, currency)}
        </MoneyText>
      </div>
      <p className="mt-1 text-xs text-subtle-foreground">
        {t('recurringAr.itemCount', { count: summary.itemCount })}
      </p>
      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <p className="text-xs text-muted-foreground">{t('recurringAr.horizon30')}</p>
          <MoneyText className="mt-0.5 block text-sm font-semibold tabular-nums text-foreground">
            {f.money(summary.total30, currency)}
          </MoneyText>
        </div>
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <p className="text-xs text-muted-foreground">{t('recurringAr.horizon60')}</p>
          <MoneyText className="mt-0.5 block text-sm font-semibold tabular-nums text-foreground">
            {f.money(summary.total60, currency)}
          </MoneyText>
        </div>
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <p className="text-xs text-muted-foreground">{t('recurringAr.horizon90')}</p>
          <MoneyText className="mt-0.5 block text-sm font-semibold tabular-nums text-foreground">
            {f.money(summary.total90, currency)}
          </MoneyText>
        </div>
      </div>
      <ul className="mt-2 divide-y text-sm">
        {summary.items.slice(0, RECURRING_PREVIEW_LIMIT).map((item, idx) => (
          <li
            key={`${item.templateId}:${item.period}:${item.dueDate}:${idx}`}
            className="flex flex-wrap items-center justify-between gap-2 py-2"
            data-testid="cash-forecast-recurring-ar-row"
          >
            <div className="min-w-0 flex-1">
              <p className="break-words font-medium text-foreground">
                {t('recurringAr.cycleLabel', {
                  period: item.period,
                  frequency: t(`recurringAr.frequency.${item.frequency}`),
                })}
              </p>
              <p className="text-xs text-subtle-foreground">
                {t('recurringAr.dueDate', { date: f.date(item.dueDate) })}
              </p>
            </div>
            <MoneyText className="shrink-0 font-medium tabular-nums text-foreground">
              {f.money(item.amount, currency)}
            </MoneyText>
          </li>
        ))}
      </ul>
      {summary.excludedGeneratedCount > 0 && (
        <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-recurring-ar-dedup">
          {t('recurringAr.dedupNote', { count: summary.excludedGeneratedCount })}
        </p>
      )}
      {summary.otherCurrenciesCount > 0 && (
        <p className="mt-1 text-xs text-subtle-foreground">
          {t('recurringAr.otherCurrenciesNote', { count: summary.otherCurrenciesCount })}
        </p>
      )}
    </div>
  );
}

// Projected 90-day outflows from queued/approved Tingee supplier disbursement batches (#13049). Hidden when empty or toggled off.
function ScheduledDisbursementsSection({
  summary,
  enabled,
  currency,
}: {
  summary: CashForecastScheduledDisbursementSummary | undefined;
  enabled: boolean;
  currency: string;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  if (!enabled || !summary || summary.items.length === 0) return null;
  return (
    <div className="mt-4 rounded-md border p-3" data-testid="cash-forecast-scheduled-disbursements">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-xs font-medium text-foreground">{t('scheduledDisbursements.title')}</h3>
          <Badge variant="secondary" className={WRAPPING_BADGE_CLASS}>
            {t('scheduledDisbursements.badge')}
          </Badge>
        </div>
        <MoneyText
          className="text-xs font-semibold tabular-nums text-foreground"
          data-testid="cash-forecast-scheduled-disbursements-total"
        >
          {f.money(summary.total90, currency)}
        </MoneyText>
      </div>
      <p className="mt-1 text-xs text-subtle-foreground">
        {t('scheduledDisbursements.itemCount', { count: summary.itemCount })}
      </p>
      <ul className="mt-2 divide-y text-sm">
        {summary.items.slice(0, RECURRING_PREVIEW_LIMIT).map((item) => (
          <li
            key={item.itemId}
            className="flex flex-wrap items-center justify-between gap-2 py-2"
            data-testid="cash-forecast-scheduled-disbursement-row"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="break-words text-xs text-subtle-foreground">
                  {t('scheduledDisbursements.scheduledOn', { date: f.date(item.scheduledDate) })}
                </span>
                <Badge variant="outline" className={WRAPPING_BADGE_CLASS}>
                  {t(`scheduledDisbursements.status.${item.status}`)}
                </Badge>
              </div>
            </div>
            <MoneyText className="shrink-0 font-medium tabular-nums text-foreground">
              {f.money(item.amount, currency)}
            </MoneyText>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-scheduled-disbursements-dedup">
        {t('scheduledDisbursements.dedupNote')}
      </p>
    </div>
  );
}

// Deterministic 30-day cash-dip warning banner (#10611): works 100% with AI off, highlights the shortfall date and upcoming payroll/tax obligations, and links directly to overdue AR reminders and AP payment scheduling.
function CashDipBanner({
  alert,
  slug,
  isGlobalOrg,
  currency,
}: {
  alert: CashForecastCashDipAlert;
  slug?: string | undefined;
  isGlobalOrg: boolean;
  currency: string;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  const org = useQuery(orpc.org.get.queryOptions());
  // SupplierPayablePanel (#supplier-payable on /$slug/vendors) is only shown to owners and admins (vendors.tsx).
  // Fail closed while org role is loading, on error, or on stale slug mismatch so non-managers never see the manager-only AP link.
  const orgMatchesForActions = !slug || !org.data?.slug || org.data.slug === slug;
  const canManagePayables = orgMatchesForActions && (org.data?.role === 'owner' || org.data?.role === 'admin');
  const hasObligations = !isZero(alert.obligations.total);
  const hasPayroll = !isZero(alert.obligations.payroll);
  const hasTax = !isZero(alert.obligations.tax);
  const uniqueLinks = Array.from(new Set(alert.actionLinks)).filter((link) => link !== 'ap_batch' || canManagePayables);
  const showLinks = Boolean(slug) && uniqueLinks.length > 0;
  return (
    <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm" data-testid="cash-forecast-dip-alert">
      <div className="flex flex-wrap items-center gap-2">
        <ProjectIcon name="alertTriangle" className="size-4 shrink-0 text-destructive" />
        <h3 className="min-w-0 font-semibold text-destructive">{t('dipAlert.title')}</h3>
        <Badge variant="destructive" className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-dip-badge">
          {t('dipAlert.badge')}
        </Badge>
      </div>
      <p className="mt-1.5 break-words text-sm text-foreground" data-testid="cash-forecast-dip-summary">
        {t('dipAlert.summary', {
          shortfall: f.money(alert.shortfall, currency),
          date: f.date(alert.date),
          balance: f.money(alert.projectedBalance, currency),
        })}
      </p>
      {hasObligations && (
        <div className="mt-2 space-y-1 text-xs text-muted-foreground" data-testid="cash-forecast-dip-obligations">
          <p className="font-medium text-foreground">{t('dipAlert.obligationsLine', { total: f.money(alert.obligations.total, currency) })}</p>
          {(hasPayroll || hasTax) && (
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {hasPayroll && (
                <span>
                  {t(isGlobalOrg ? 'dipAlert.obligationsPayrollGlobal' : 'dipAlert.obligationsPayroll', {
                    amount: f.money(alert.obligations.payroll, currency),
                  })}
                </span>
              )}
              {hasTax && <span>{t('dipAlert.obligationsTax', { amount: f.money(alert.obligations.tax, currency) })}</span>}
            </div>
          )}
        </div>
      )}
      {showLinks && slug && (
        <div className="mt-3">
          <p className="text-xs font-medium text-muted-foreground">{t('dipAlert.actionsHint')}</p>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {uniqueLinks.map((link) =>
              link === 'overdue_ar' ? (
                <Link
                  key="overdue_ar"
                  to="/$slug/payment-reminders"
                  params={{ slug }}
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: DEEP_LINK_BUTTON_CLASS })}
                  data-testid="cash-forecast-dip-link-overdue-ar"
                >
                  {t('dipAlert.overdueArLink')}
                </Link>
              ) : (
                <Link
                  key="ap_batch"
                  to="/$slug/vendors"
                  params={{ slug }}
                  hash="supplier-payable"
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: DEEP_LINK_BUTTON_CLASS })}
                  data-testid="cash-forecast-dip-link-ap-batch"
                >
                  {t('dipAlert.apBatchLink')}
                </Link>
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// Itemized auto-projected recurring fixed expenses from active templates (#10611). Hidden when empty for clean 1-person company zero-state.
function RecurringExpensesSection({
  items,
  truncated,
  isGlobalOrg,
  currency,
}: {
  items: readonly CashForecastRecurringExpense[];
  truncated: boolean;
  isGlobalOrg: boolean;
  currency: string;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;
  const total = toMoney(sum(items.map((item) => item.amount)));
  const visibleItems = expanded || items.length <= RECURRING_PREVIEW_LIMIT ? items : items.slice(0, RECURRING_PREVIEW_LIMIT);
  const hiddenCount = items.length - visibleItems.length;
  return (
    <div className="mt-4 rounded-md border p-3" data-testid="cash-forecast-recurring-expenses">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-xs font-medium text-foreground">{t('autoOutflows.recurringTitle')}</h3>
          <Badge variant="secondary" className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-recurring-badge">
            {t('autoOutflows.badge')}
          </Badge>
          {truncated && (
            <Badge variant="warning" className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-recurring-truncated-badge">
              {t('autoOutflows.truncatedBadge')}
            </Badge>
          )}
        </div>
        <MoneyText className="text-xs font-semibold text-foreground" data-testid="cash-forecast-recurring-total">
          {f.money(total, currency)}
        </MoneyText>
      </div>
      <p className="mt-1 text-xs text-subtle-foreground">{t('autoOutflows.recurringCount', { count: items.length })}</p>
      <ul className="mt-2 divide-y text-sm">
        {visibleItems.map((item, idx) => {
          const categoryKey = isExpenseCategory(item.category) ? item.category : 'office_other';
          const categoryLabel =
            isGlobalOrg && categoryKey === 'payroll_bhxh'
              ? t('autoOutflows.payrollCategoryGlobal')
              : t(`autoOutflows.categories.${categoryKey}`);
          return (
            <li key={`${item.templateId}:${item.period}:${item.dueDate}:${idx}`} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="cash-forecast-recurring-row">
              <div className="min-w-0 flex-1">
                <p className="break-words font-medium text-foreground">{categoryLabel}</p>
                <p className="text-xs text-subtle-foreground">{t('autoOutflows.recurringDue', { period: item.period, date: f.date(item.dueDate) })}</p>
              </div>
              <MoneyText className="shrink-0 font-medium text-foreground">{f.money(item.amount, currency)}</MoneyText>
            </li>
          );
        })}
      </ul>
      {items.length > RECURRING_PREVIEW_LIMIT && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          className="mt-2 inline-flex min-h-11 items-center rounded-md border px-3 py-2 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="cash-forecast-recurring-toggle"
        >
          {expanded ? t('autoOutflows.recurringShowLess') : t('autoOutflows.recurringShowMore', { count: hiddenCount })}
        </button>
      )}
      <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-recurring-dedup-note">
        {t('autoOutflows.recurringDedupNote')}
      </p>
      {truncated && (
        <p className="mt-1 text-xs text-warning" role="status">
          {t('autoOutflows.truncatedNote')}
        </p>
      )}
    </div>
  );
}

// Itemized auto-projected monthly payroll and statutory insurance outflow derived from posted ledger history (#10611). Hidden when no payroll baseline exists.
function PayrollEstimateSection({
  estimate,
  truncated,
  isGlobalOrg,
  currency,
}: {
  estimate: CashForecastPayrollEstimate | undefined;
  truncated: boolean;
  isGlobalOrg: boolean;
  currency: string;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  if (!estimate || estimate.baselinePeriod === null || (isZero(estimate.monthlyTotal) && estimate.occurrences.length === 0)) return null;
  const hasOccurrences = estimate.occurrences.length > 0;
  const total = hasOccurrences ? toMoney(sum(estimate.occurrences.map((occ) => occ.totalAmount))) : '0';
  return (
    <div className="mt-4 rounded-md border p-3" data-testid="cash-forecast-payroll-estimate">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-xs font-medium text-foreground">
            {t(isGlobalOrg ? 'autoOutflows.payrollTitleGlobal' : 'autoOutflows.payrollTitle')}
          </h3>
          <Badge variant="secondary" className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-payroll-badge">
            {t('autoOutflows.badge')}
          </Badge>
          {truncated && (
            <Badge variant="warning" className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-payroll-truncated-badge">
              {t('autoOutflows.truncatedBadge')}
            </Badge>
          )}
        </div>
        {hasOccurrences && (
          <MoneyText className="text-xs font-semibold text-foreground" data-testid="cash-forecast-payroll-total">
            {f.money(total, currency)}
          </MoneyText>
        )}
      </div>
      {hasOccurrences ? (
        <>
          <p className="mt-1 text-xs text-subtle-foreground" data-testid="cash-forecast-payroll-baseline">
            {t('autoOutflows.payrollBaseline', {
              period: estimate.baselinePeriod,
              day: String(estimate.payDayOfMonth),
              monthly: f.money(estimate.monthlyTotal, currency),
            })}
          </p>
          <ul className="mt-2 divide-y text-sm">
            {estimate.occurrences.map((occ) => {
              const hasNet = !isZero(occ.netPayAmount);
              const hasIns = !isZero(occ.statutoryInsuranceAmount);
              return (
                <li key={`${occ.period}:${occ.dueDate}`} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="cash-forecast-payroll-row">
                  <div className="min-w-0 flex-1">
                    <p className="break-words font-medium text-foreground">{t('autoOutflows.payrollOccurrence', { period: occ.period })}</p>
                    <p className="text-xs text-subtle-foreground">{t('autoOutflows.payrollDue', { date: f.date(occ.dueDate) })}</p>
                    {(hasNet || hasIns) && (
                      <p className="break-words text-xs text-muted-foreground">
                        {hasNet && hasIns
                          ? t(isGlobalOrg ? 'autoOutflows.payrollNetAndInsuranceGlobal' : 'autoOutflows.payrollNetAndInsurance', {
                              net: f.money(occ.netPayAmount, currency),
                              insurance: f.money(occ.statutoryInsuranceAmount, currency),
                            })
                          : hasNet
                            ? t('autoOutflows.payrollNetOnly', { net: f.money(occ.netPayAmount, currency) })
                            : t(isGlobalOrg ? 'autoOutflows.payrollInsuranceOnlyGlobal' : 'autoOutflows.payrollInsuranceOnly', {
                                insurance: f.money(occ.statutoryInsuranceAmount, currency),
                              })}
                      </p>
                    )}
                  </div>
                  <MoneyText className="shrink-0 font-medium text-foreground">{f.money(occ.totalAmount, currency)}</MoneyText>
                </li>
              );
            })}
          </ul>
          <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-payroll-dedup-note">
            {t(isGlobalOrg ? 'autoOutflows.payrollDedupNoteGlobal' : 'autoOutflows.payrollDedupNote')}
          </p>
        </>
      ) : (
        <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-payroll-all-deduped">
          {t(isGlobalOrg ? 'autoOutflows.payrollAllDedupedGlobal' : 'autoOutflows.payrollAllDeduped', {
            period: estimate.baselinePeriod,
            monthly: f.money(estimate.monthlyTotal, currency),
          })}
        </p>
      )}
      {truncated && (
        <p className="mt-1 text-xs text-warning" role="status">
          {t('autoOutflows.truncatedNote')}
        </p>
      )}
    </div>
  );
}

function ProjectInflowsSection({
  summary,
  includeProjectInflows,
  isGlobalOrg,
  onToggleProjectInflows,
}: {
  summary: CashForecastProjectInflowsSummary | undefined;
  includeProjectInflows: boolean;
  isGlobalOrg: boolean;
  onToggleProjectInflows?: (() => void) | undefined;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  return (
    <div className="mt-4 rounded-md border p-3" data-testid="cash-forecast-project-inflows">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-medium text-foreground">{t('projectInflows.title')}</h3>
          <Badge variant="secondary" className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-project-inflows-badge">
            {t('projectInflows.badge')}
          </Badge>
          <InfoPopover label={t('projectInflows.title')} side="bottom" align="start">
            {t('projectInflows.toggleHint')}
          </InfoPopover>
        </div>
        <button
          type="button"
          aria-pressed={includeProjectInflows}
          onClick={onToggleProjectInflows}
          className="inline-flex min-h-11 items-center rounded-md border px-3 py-2 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="cash-forecast-project-inflows-toggle"
        >
          {includeProjectInflows ? t('projectInflows.toggleOn') : t('projectInflows.toggleOff')}
        </button>
      </div>
      {!includeProjectInflows ? (
        <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-project-inflows-off">
          {t('projectInflows.offNote')}
        </p>
      ) : !summary || !summary.available ? (
        <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-project-inflows-unavailable">
          {t('projectInflows.unavailableNote')}
        </p>
      ) : (
        <>
          {summary.itemCount > 0 ? (
            <>
              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3" data-testid="cash-forecast-project-inflows-horizons">
                <div className="rounded-md bg-muted/50 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('projectInflows.horizon30')}</p>
                  <MoneyText className="mt-0.5 block text-sm font-semibold text-foreground">{f.money(summary.total30, summary.currency)}</MoneyText>
                </div>
                <div className="rounded-md bg-muted/50 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('projectInflows.horizon60')}</p>
                  <MoneyText className="mt-0.5 block text-sm font-semibold text-foreground">{f.money(summary.total60, summary.currency)}</MoneyText>
                </div>
                <div className="rounded-md bg-muted/50 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('projectInflows.horizon90')}</p>
                  <MoneyText className="mt-0.5 block text-sm font-semibold text-foreground">{f.money(summary.total90, summary.currency)}</MoneyText>
                </div>
              </div>
              <DisclosureCard
                title={t('projectInflows.confidenceBreakdownTitle')}
                badge={
                  <span className="text-xs text-muted-foreground">
                    {t('projectInflows.itemCount', { count: String(summary.itemCount) })}
                  </span>
                }
                className="mt-3"
                data-testid="cash-forecast-project-inflows-breakdown"
              >
                <ul className="divide-y text-xs">
                  <li className="flex items-center justify-between gap-2 py-2" data-testid="cash-forecast-project-inflows-high">
                    <span className="text-muted-foreground">{t('projectInflows.confidence.high')}</span>
                    <MoneyText className="font-medium text-foreground">{f.money(summary.byConfidence.high, summary.currency)}</MoneyText>
                  </li>
                  <li className="flex items-center justify-between gap-2 py-2" data-testid="cash-forecast-project-inflows-medium">
                    <span className="text-muted-foreground">{t('projectInflows.confidence.medium')}</span>
                    <MoneyText className="font-medium text-foreground">{f.money(summary.byConfidence.medium, summary.currency)}</MoneyText>
                  </li>
                  <li className="flex items-center justify-between gap-2 py-2" data-testid="cash-forecast-project-inflows-projected">
                    <span className="text-muted-foreground">{t('projectInflows.confidence.projected')}</span>
                    <MoneyText className="font-medium text-foreground">{f.money(summary.byConfidence.projected, summary.currency)}</MoneyText>
                  </li>
                </ul>
              </DisclosureCard>
            </>
          ) : (
            <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-project-inflows-empty">
              {t('projectInflows.emptyNote')}
            </p>
          )}
          <div className="mt-2 space-y-1 text-xs text-subtle-foreground">
            {summary.excludedAlreadyInvoicedCount > 0 && (
              <p data-testid="cash-forecast-project-inflows-excluded">
                {t(isGlobalOrg ? 'projectInflows.excludedNoteGlobal' : 'projectInflows.excludedNote', {
                  count: String(summary.excludedAlreadyInvoicedCount),
                })}
              </p>
            )}
            {summary.otherCurrenciesCount > 0 && (
              <p data-testid="cash-forecast-project-inflows-other-currencies">
                {t('projectInflows.otherCurrenciesNote', { count: String(summary.otherCurrenciesCount) })}
              </p>
            )}
            <p data-testid="cash-forecast-project-inflows-org-scope">{t('projectInflows.orgScopedNote')}</p>
            {summary.truncated && (
              <p className="text-warning" role="status">
                {t('projectInflows.truncatedNote')}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function CashForecastView({
  data,
  version,
  slug,
  includeTaxEstimates = data.includeTaxEstimates,
  onToggleTaxEstimates,
  projectsAppEnabled = false,
  includeProjectInflows = data.includeProjectInflows === true,
  onToggleProjectInflows,
  sourceToggles: controlledSourceToggles,
  onToggleSource,
  scenarioInputs: controlledScenarioInputs,
  scenarioOpen: controlledScenarioOpen,
  onScenarioInputsChange,
  onScenarioReset,
  onScenarioOpenChange,
}: {
  data: CashForecast;
  version?: string | undefined;
  slug?: string | undefined;
  includeTaxEstimates?: boolean | undefined;
  onToggleTaxEstimates?: (() => void) | undefined;
  projectsAppEnabled?: boolean | undefined;
  includeProjectInflows?: boolean | undefined;
  onToggleProjectInflows?: (() => void) | undefined;
  sourceToggles?: CashForecastSourceToggles | undefined;
  onToggleSource?: ((source: CashForecastSourceTag) => void) | undefined;
  scenarioInputs?: ScenarioInputs | undefined;
  scenarioOpen?: boolean | undefined;
  onScenarioInputsChange?: ((next: ScenarioInputs) => void) | undefined;
  onScenarioReset?: (() => void) | undefined;
  onScenarioOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const t = useTranslations('financeCashForecast');
  const tItems = useTranslations('financeCashForecast.items');
  const tBaselineCsv = useTranslations('financeOverview.cashForecast.baselineCsv');
  const obligations = useTranslations('taxCalendar.obligations');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug) && org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency;
  const enteredItemsQuery = useQuery({
    ...orpc.financeCashForecast.items.queryOptions({ input: { legalEntityId: data.legalEntityId } }),
    enabled: orgMatchesSlug,
  });
  const enteredItems = orgMatchesSlug ? (enteredItemsQuery.data?.items ?? []) : [];
  const explainVersion = useMemo(() => version ?? cashForecastExplainFingerprint(data), [data, version]);
  const negative = isNegative(data.low.balance);
  const left = data.notIncluded
    .map((key) => (isGlobalOrg && key === 'insurance' ? t('notIncluded.insuranceGlobal') : t(`notIncluded.${key}`)))
    .join(', ');
  const showTaxSection = !isGlobalOrg && (data.taxEstimates.length > 0 || !includeTaxEstimates);
  const showProjectInflowsSection = projectsAppEnabled || data.projectInflows !== undefined;
  const recurringExpenses = data.recurringExpenses ?? [];
  const effectiveSourceToggles: CashForecastSourceToggles = controlledSourceToggles ??
    data.sourceToggles ?? {
      openArAp: true,
      recurringAr: true,
      scheduledDisbursements: true,
      manual: true,
    };
  const scenarioScopeKey = `${slug ?? ''}:${data.legalEntityId}`;
  const [baselineCsvState, setBaselineCsvState] = useState<{
    scopeKey: string;
    status: string | null;
  }>(() => ({
    scopeKey: scenarioScopeKey,
    status: null,
  }));
  if (baselineCsvState.scopeKey !== scenarioScopeKey) {
    setBaselineCsvState({
      scopeKey: scenarioScopeKey,
      status: null,
    });
  }
  const baselineCsvStatus =
    baselineCsvState.scopeKey === scenarioScopeKey ? baselineCsvState.status : null;
  const [uncontrolledScenarioState, setUncontrolledScenarioState] = useState<{
    scopeKey: string;
    inputs: ScenarioInputs;
    open: boolean;
  }>(() => ({
    scopeKey: scenarioScopeKey,
    inputs: { ...DEFAULT_SCENARIO_INPUTS },
    open: false,
  }));
  if (controlledScenarioInputs === undefined && uncontrolledScenarioState.scopeKey !== scenarioScopeKey) {
    setUncontrolledScenarioState({
      scopeKey: scenarioScopeKey,
      inputs: { ...DEFAULT_SCENARIO_INPUTS },
      open: false,
    });
  }
  const scenarioInputs =
    controlledScenarioInputs ??
    (uncontrolledScenarioState.scopeKey === scenarioScopeKey
      ? uncontrolledScenarioState.inputs
      : DEFAULT_SCENARIO_INPUTS);
  const scenarioOpen =
    controlledScenarioOpen ??
    (uncontrolledScenarioState.scopeKey === scenarioScopeKey ? uncontrolledScenarioState.open : false);
  const scenarioProjection = useMemo(
    () => projectCashForecastScenario(data, scenarioInputs, bookCurrency),
    [data, scenarioInputs, bookCurrency],
  );
  const handleScenarioInputsChange = (next: ScenarioInputs): void => {
    if (onScenarioInputsChange) {
      onScenarioInputsChange(next);
      return;
    }
    setUncontrolledScenarioState((prev) => ({
      scopeKey: scenarioScopeKey,
      inputs: next,
      open: prev.scopeKey === scenarioScopeKey ? prev.open : false,
    }));
  };
  const handleScenarioReset = (): void => {
    if (onScenarioReset) {
      onScenarioReset();
      return;
    }
    setUncontrolledScenarioState((prev) => ({
      scopeKey: scenarioScopeKey,
      inputs: { ...DEFAULT_SCENARIO_INPUTS },
      open: prev.scopeKey === scenarioScopeKey ? prev.open : false,
    }));
  };
  const handleScenarioOpenChange = (nextOpen: boolean): void => {
    if (onScenarioOpenChange) {
      onScenarioOpenChange(nextOpen);
      return;
    }
    setUncontrolledScenarioState((prev) => ({
      scopeKey: scenarioScopeKey,
      inputs: prev.scopeKey === scenarioScopeKey ? prev.inputs : { ...DEFAULT_SCENARIO_INPUTS },
      open: nextOpen,
    }));
  };
  const handleExportBaselineCsv = (): void => {
    if (!orgMatchesSlug) return;
    const csvLabels: BaselineRunwayCsvLabels = {
      headers: {
        section: tBaselineCsv('headers.section'),
        item: tBaselineCsv('headers.item'),
        category: tBaselineCsv('headers.category'),
        direction: tBaselineCsv('headers.direction'),
        date: tBaselineCsv('headers.date'),
        period: tBaselineCsv('headers.period'),
        amount: tBaselineCsv('headers.amount'),
        inflows: tBaselineCsv('headers.inflows'),
        outflows: tBaselineCsv('headers.outflows'),
        currency: tBaselineCsv('headers.currency'),
        notes: tBaselineCsv('headers.notes'),
        sourceTag: tBaselineCsv('headers.sourceTag'),
      },
      sections: {
        overview: tBaselineCsv('sections.overview'),
        checkpoints: tBaselineCsv('sections.checkpoints'),
        recurringAr: tBaselineCsv('sections.recurringAr'),
        scheduledDisbursements: tBaselineCsv('sections.scheduledDisbursements'),
        recurringExpenses: tBaselineCsv('sections.recurringExpenses'),
        payroll: isGlobalOrg ? tBaselineCsv('sections.payrollGlobal') : tBaselineCsv('sections.payroll'),
        taxEstimates: tBaselineCsv('sections.taxEstimates'),
        taxMarkers: tBaselineCsv('sections.taxMarkers'),
        enteredItems: tBaselineCsv('sections.enteredItems'),
        caveats: tBaselineCsv('sections.caveats'),
      },
      directions: {
        balance: tBaselineCsv('directions.balance'),
        inflow: tBaselineCsv('directions.inflow'),
        outflow: tBaselineCsv('directions.outflow'),
        net: tBaselineCsv('directions.net'),
        notice: tBaselineCsv('directions.notice'),
      },
      rows: {
        openingCash: tBaselineCsv('rows.openingCash'),
        lowestBalance: tBaselineCsv('rows.lowestBalance'),
        troughWarning: tBaselineCsv('rows.troughWarning'),
        cashDip30: tBaselineCsv('rows.cashDip30'),
        overdueNotCounted: tBaselineCsv('rows.overdueNotCounted'),
        unlinkedNotCounted: tBaselineCsv('rows.unlinkedNotCounted'),
        checkpointHorizon: (days) => tBaselineCsv('rows.checkpointHorizon', { days: String(days) }),
        recurringArItem: (period, frequency) =>
          tBaselineCsv('rows.recurringArItem', {
            period,
            frequency:
              frequency === 'yearly'
                ? t('recurringAr.frequency.yearly')
                : frequency === 'quarterly'
                  ? t('recurringAr.frequency.quarterly')
                  : t('recurringAr.frequency.monthly'),
          }),
        scheduledDisbursementItem: (status) =>
          tBaselineCsv('rows.scheduledDisbursementItem', {
            status:
              status === 'queued' || status === 'submitting' || status === 'submitted' || status === 'ambiguous'
                ? t(`scheduledDisbursements.status.${status}`)
                : status,
          }),
        payrollBaseline: tBaselineCsv('rows.payrollBaseline'),
        payrollOccurrence: (period) => tBaselineCsv('rows.payrollOccurrence', { period }),
        payrollAllDeduped: tBaselineCsv('rows.payrollAllDeduped'),
        enteredInflowTotal: tBaselineCsv('rows.enteredInflowTotal'),
        enteredOutflowTotal: tBaselineCsv('rows.enteredOutflowTotal'),
        enteredNetTotal: tBaselineCsv('rows.enteredNetTotal'),
        payableTermsBasis: tBaselineCsv('rows.payableTermsBasis'),
        notIncluded: tBaselineCsv('rows.notIncluded'),
        truncatedWarning: tBaselineCsv('rows.truncatedWarning'),
        enteredItemsUnavailable: tBaselineCsv('rows.enteredItemsUnavailable'),
      },
      notes: {
        asOfOpening: (date) => tBaselineCsv('notes.asOfOpening', { date }),
        negativeLow: tBaselineCsv('notes.negativeLow'),
        troughWarningDetail: (balance, shortfall, driver) =>
          tBaselineCsv('notes.troughWarningDetail', { balance, shortfall, driver }),
        cashDipDetail: (balance, payroll, tax, total) =>
          tBaselineCsv('notes.cashDipDetail', { balance, payroll, tax, total }),
        netChangeFromOpening: (delta) => tBaselineCsv('notes.netChangeFromOpening', { delta }),
        checkpointShortHorizon: tBaselineCsv('notes.checkpointShortHorizon'),
        recurringArAutoProjected: tBaselineCsv('notes.recurringArAutoProjected'),
        scheduledDisbursementAutoProjected: tBaselineCsv('notes.scheduledDisbursementAutoProjected'),
        recurringAutoProjected: tBaselineCsv('notes.recurringAutoProjected'),
        payrollBaselineDetail: (period, day) =>
          tBaselineCsv('notes.payrollBaselineDetail', { period, day: String(day) }),
        payrollAllDedupedDetail: (period, monthly) =>
          tBaselineCsv('notes.payrollAllDedupedDetail', { period, monthly }),
        taxEstimateNote: tBaselineCsv('notes.taxEstimateNote'),
        taxMarkerNote: tBaselineCsv('notes.taxMarkerNote'),
        enteredSummaryCount: (count) => tBaselineCsv('notes.enteredSummaryCount', { count: String(count) }),
        enteredItemSchedule: (firstDate, endDate, nextDate) => {
          const nextLabel = nextDate ?? tBaselineCsv('notes.noNextOccurrence');
          return endDate
            ? tBaselineCsv('notes.enteredItemScheduleWithEnd', { firstDate, endDate, nextDate: nextLabel })
            : tBaselineCsv('notes.enteredItemSchedule', { firstDate, nextDate: nextLabel });
        },
        payableTermsDetail:
          data.estimatedPayables === false ? t('termsConcrete') : t('estimates', { days: String(data.payableTermsDays) }),
        notIncludedDetail: left,
        truncatedDetail: t('truncated'),
        enteredItemsUnavailableDetail: tBaselineCsv('notes.enteredItemsUnavailableDetail'),
      },
      expenseCategoryLabel: (category) => {
        const key = isExpenseCategory(category) ? category : 'office_other';
        return isGlobalOrg && key === 'payroll_bhxh'
          ? t('autoOutflows.payrollCategoryGlobal')
          : t(`autoOutflows.categories.${key}`);
      },
      taxEstimateLabel: (kind, period) =>
        kind === 'vat_payable'
          ? t('taxEstimates.vatPayable', { period })
          : kind === 'fct_payable'
            ? t('taxEstimates.fctPayable', { period })
            : kind === 'pit_withholding'
              ? t('taxEstimates.pitWithholding', { period })
              : t('taxEstimates.citProvisional', { period }),
      taxObligationLabel: (obligation) => (isObligation(obligation) ? obligations(obligation) : obligation),
      enteredCategoryLabel: (category) => tItems(`category.${category}`),
      enteredDirectionLabel: (direction) => tItems(`direction.${direction}`),
      enteredRecurrenceLabel: (recurrence) => tItems(`recurrence.${recurrence}`),
    };
    try {
      const csv = buildCashForecastBaselineCsv({
        data,
        enteredItems,
        enteredItemsUnavailable: enteredItemsQuery.isError || enteredItemsQuery.data === undefined,
        currency: bookCurrency,
        isGlobalOrg,
        labels: csvLabels,
      });
      const filename = downloadCashForecastCsv(
        baselineRunwayCsvFilename(data.asOf, slug),
        csv,
      );
      setBaselineCsvState({
        scopeKey: scenarioScopeKey,
        status: tBaselineCsv('exportedStatus', { filename }),
      });
    } catch {
      setBaselineCsvState({
        scopeKey: scenarioScopeKey,
        status: tBaselineCsv('exportFailed'),
      });
    }
  };
  return (
    <section aria-labelledby="cash-forecast-title" className="mt-8" data-testid="cash-forecast">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 id="cash-forecast-title" className="text-sm font-semibold">
              {t('title')}
            </h2>
            <InfoPopover label={t('title')} side="bottom" align="start">
              {t('subtitleInfo')}
            </InfoPopover>
          </div>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!orgMatchesSlug}
          onClick={handleExportBaselineCsv}
          aria-label={tBaselineCsv('exportAria')}
          className="h-auto min-h-11 max-w-full shrink-0 whitespace-normal px-3 py-2 text-left"
          data-testid="cash-forecast-baseline-csv-btn"
        >
          <ProjectIcon name="download" className="size-4 shrink-0" />
          <span>{tBaselineCsv('exportButton')}</span>
        </Button>
      </div>
      {baselineCsvStatus && (
        <p
          role="status"
          aria-live="polite"
          className="mt-2 break-words text-xs text-muted-foreground"
          data-testid="cash-forecast-baseline-csv-status"
        >
          {baselineCsvStatus}
        </p>
      )}
      <Card className="mt-3 p-4">
        <p className="text-sm text-muted-foreground">{t('opening', { date: f.date(data.asOf), amount: f.money(data.openingCash, bookCurrency) })}</p>
        <p className={negative ? 'mt-1 text-base font-semibold text-destructive' : 'mt-1 text-base font-semibold text-foreground'} data-testid="cash-forecast-low">
          {t('low', { date: f.date(data.low.date), amount: f.money(data.low.balance, bookCurrency) })}
        </p>
        {negative && (
          <p className="mt-1 text-xs text-destructive" role="status">
            {t('lowNegative')}
          </p>
        )}
        <SourcePillsBar
          toggles={effectiveSourceToggles}
          recurringArCount={data.recurringAr?.itemCount ?? 0}
          scheduledDisbursementCount={data.scheduledDisbursements?.itemCount ?? 0}
          onToggleSource={onToggleSource}
        />
        {data.troughWarning && <TroughWarningBanner warning={data.troughWarning} currency={bookCurrency} />}
        {data.cashDipAlert && <CashDipBanner alert={data.cashDipAlert} slug={slug} isGlobalOrg={isGlobalOrg} currency={bookCurrency} />}
        <CashForecastLine
          data={data}
          currency={bookCurrency}
          scenarioSeries={scenarioProjection.active ? scenarioProjection.series : undefined}
          scenarioLow={scenarioProjection.active ? scenarioProjection.low : undefined}
        />
        <div className="mt-4">
          <Table>
            <caption className="sr-only">{t('table.caption')}</caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('table.after')}</TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.balance')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.in')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.out')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.checkpoints.map((c) => (
                <TableRow key={c.days}>
                  <TableHead scope="row" className="font-normal">
                    {t('table.days', { days: c.days })}
                    <span className="block text-xs text-subtle-foreground">{f.date(c.date)}</span>
                  </TableHead>
                  <TableCell className={isNegative(c.balance) ? 'text-right font-medium tabular-nums text-destructive' : 'text-right font-medium tabular-nums'}>{f.money(c.balance, bookCurrency)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.money(c.receipts, bookCurrency)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.money(c.payments, bookCurrency)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <CashForecastScenarioPanel
          key={scenarioScopeKey}
          data={data}
          currency={bookCurrency}
          orgSlug={orgMatchesSlug ? slug : undefined}
          inputs={scenarioInputs}
          projection={scenarioProjection}
          active={scenarioProjection.active}
          open={scenarioOpen}
          onOpenChange={handleScenarioOpenChange}
          onChangeInputs={handleScenarioInputsChange}
          onReset={handleScenarioReset}
        />
        <Explanation
          legalEntityId={data.legalEntityId}
          version={explainVersion}
          includeTaxEstimates={isGlobalOrg ? false : includeTaxEstimates}
          includeProjectInflows={includeProjectInflows}
          sourceToggles={effectiveSourceToggles}
          enabled={orgMatchesSlug}
        />
        <RecurringArSection summary={data.recurringAr} enabled={effectiveSourceToggles.recurringAr} currency={bookCurrency} />
        <ScheduledDisbursementsSection
          summary={data.scheduledDisbursements}
          enabled={effectiveSourceToggles.scheduledDisbursements}
          currency={bookCurrency}
        />
        {showProjectInflowsSection && (
          <ProjectInflowsSection
            summary={data.projectInflows}
            includeProjectInflows={includeProjectInflows}
            isGlobalOrg={isGlobalOrg}
            onToggleProjectInflows={onToggleProjectInflows}
          />
        )}
        <RecurringExpensesSection key={data.legalEntityId} items={recurringExpenses} truncated={data.truncated} isGlobalOrg={isGlobalOrg} currency={bookCurrency} />
        <PayrollEstimateSection estimate={data.payrollEstimate} truncated={data.truncated} isGlobalOrg={isGlobalOrg} currency={bookCurrency} />
        {showTaxSection && (
          <div className="mt-4 rounded-md border p-3" data-testid="cash-forecast-tax-estimates">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-foreground">{t('taxEstimates.title')}</h3>
              <button
                type="button"
                aria-pressed={includeTaxEstimates}
                title={t('taxEstimates.toggleHint')}
                onClick={onToggleTaxEstimates}
                className="inline-flex min-h-11 items-center rounded-md border px-3 py-2 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="cash-forecast-tax-toggle"
              >
                {includeTaxEstimates ? t('taxEstimates.toggleOn') : t('taxEstimates.toggleOff')}
              </button>
            </div>
            {data.taxEstimates.length > 0 ? (
              <>
                <ul className="mt-2 divide-y text-sm">
                  {data.taxEstimates.map((est) => (
                    <li key={`${est.kind}:${est.period}:${est.dueDate}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-words font-medium text-foreground">
                            {est.kind === 'vat_payable'
                              ? t('taxEstimates.vatPayable', { period: est.period })
                              : est.kind === 'fct_payable'
                                ? t('taxEstimates.fctPayable', { period: est.period })
                                : est.kind === 'pit_withholding'
                                  ? t('taxEstimates.pitWithholding', { period: est.period })
                                  : t('taxEstimates.citProvisional', { period: est.period })}
                          </span>
                          <Badge variant="secondary" className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-tax-estimate-badge">
                            {t('taxEstimates.badge')}
                          </Badge>
                        </div>
                        <p className="text-xs text-subtle-foreground">{t('taxEstimates.dueDate', { date: f.date(est.dueDate) })}</p>
                      </div>
                      <MoneyText className="shrink-0 font-medium text-foreground">{f.money(est.amount, bookCurrency)}</MoneyText>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-muted-foreground" data-testid="cash-forecast-tax-note">
                  {t('taxEstimates.lyNote')}
                </p>
              </>
            ) : (
              <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-tax-hidden">
                {t('taxEstimates.hiddenNote')}
              </p>
            )}
          </div>
        )}
        <ul className="mt-4 space-y-1 text-xs text-subtle-foreground">
          <li>{data.estimatedPayables === false ? t('termsConcrete') : t('estimates', { days: String(data.payableTermsDays) })}</li>
          {!isZero(data.overdueReceiptsNotCounted) && <li>{t('overdue', { amount: f.money(data.overdueReceiptsNotCounted, bookCurrency) })}</li>}
          {!isZero(data.unlinkedReceivablesNotCounted) && <li>{t('unlinked', { amount: f.money(data.unlinkedReceivablesNotCounted, bookCurrency) })}</li>}
          {data.notIncluded.length > 0 && <li>{t('notIncluded.line', { items: left })}</li>}
          {!isGlobalOrg && data.taxMarkers.length > 0 && (
            <li>
              {t('taxMarkers')}{' '}
              {data.taxMarkers.map((m) => `${f.date(m.dueDate)} ${isObligation(m.obligation) ? obligations(m.obligation) : m.obligation}`).join('; ')}
            </li>
          )}
          {data.truncated && (
            <li className="text-warning" role="status">
              {t('truncated')}
            </li>
          )}
        </ul>
        <CashForecastItems
          slug={slug}
          legalEntityId={data.legalEntityId}
          currency={bookCurrency}
          isGlobalOrg={isGlobalOrg}
        />
      </Card>
    </section>
  );
}

// The card of the Tổng quan: the forecast of the chosen legal entity, read again with the screen.
export function CashForecastCard({ slug, legalEntityId, ready }: { slug?: string | undefined; legalEntityId: string | undefined; ready: boolean }) {
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug) && org.data?.slug === slug;
  const live = useStreamLive();
  const projectsAppEnabled = useProjectsAppEnabled(ready && orgMatchesSlug);
  // Hold toggles and What-If scenario state scoped to [slug, legalEntityId] above CashForecastCard's early returns
  // so toggling tax/project inflows or transient background refetch errors never discard scenario levers, while
  // immediately resetting toggles and scenario state whenever [slug, legalEntityId] changes.
  const cardScenarioScopeKey = `${slug ?? ''}:${legalEntityId ?? ''}`;
  const [cardToggleState, setCardToggleState] = useState<{
    scopeKey: string;
    includeTaxEstimates: boolean;
    includeProjectInflows: boolean;
    includeOpenArAp: boolean;
    includeRecurringAr: boolean;
    includeScheduledDisbursements: boolean;
    includeManualItems: boolean;
  }>(() => ({
    scopeKey: cardScenarioScopeKey,
    includeTaxEstimates: true,
    includeProjectInflows: false,
    includeOpenArAp: true,
    includeRecurringAr: true,
    includeScheduledDisbursements: true,
    includeManualItems: true,
  }));
  if (cardToggleState.scopeKey !== cardScenarioScopeKey) {
    setCardToggleState({
      scopeKey: cardScenarioScopeKey,
      includeTaxEstimates: true,
      includeProjectInflows: false,
      includeOpenArAp: true,
      includeRecurringAr: true,
      includeScheduledDisbursements: true,
      includeManualItems: true,
    });
  }
  const includeTaxEstimates =
    cardToggleState.scopeKey === cardScenarioScopeKey ? cardToggleState.includeTaxEstimates : true;
  const includeProjectInflows =
    cardToggleState.scopeKey === cardScenarioScopeKey ? cardToggleState.includeProjectInflows : false;
  const sourceToggles: CashForecastSourceToggles = {
    openArAp: cardToggleState.scopeKey === cardScenarioScopeKey ? cardToggleState.includeOpenArAp : true,
    recurringAr: cardToggleState.scopeKey === cardScenarioScopeKey ? cardToggleState.includeRecurringAr : true,
    scheduledDisbursements:
      cardToggleState.scopeKey === cardScenarioScopeKey ? cardToggleState.includeScheduledDisbursements : true,
    manual: cardToggleState.scopeKey === cardScenarioScopeKey ? cardToggleState.includeManualItems : true,
  };
  const [cardScenarioState, setCardScenarioState] = useState<{
    scopeKey: string;
    inputs: ScenarioInputs;
    open: boolean;
  }>(() => ({
    scopeKey: cardScenarioScopeKey,
    inputs: { ...DEFAULT_SCENARIO_INPUTS },
    open: false,
  }));
  if (cardScenarioState.scopeKey !== cardScenarioScopeKey) {
    setCardScenarioState({
      scopeKey: cardScenarioScopeKey,
      inputs: { ...DEFAULT_SCENARIO_INPUTS },
      open: false,
    });
  }
  const activeCardScenarioInputs =
    cardScenarioState.scopeKey === cardScenarioScopeKey ? cardScenarioState.inputs : DEFAULT_SCENARIO_INPUTS;
  const activeCardScenarioOpen =
    cardScenarioState.scopeKey === cardScenarioScopeKey ? cardScenarioState.open : false;
  const effectiveIncludeProjectInflows = projectsAppEnabled && includeProjectInflows;
  const input = {
    ...(legalEntityId ? { legalEntityId } : {}),
    includeTaxEstimates,
    ...(effectiveIncludeProjectInflows ? { includeProjectInflows: true } : {}),
    ...(!sourceToggles.openArAp ? { includeOpenArAp: false } : {}),
    ...(!sourceToggles.recurringAr ? { includeRecurringAr: false } : {}),
    ...(!sourceToggles.scheduledDisbursements ? { includeScheduledDisbursements: false } : {}),
    ...(!sourceToggles.manual ? { includeManualItems: false } : {}),
  };
  const query = useQuery({
    ...orpc.financeCashForecast.get.queryOptions({ input }),
    enabled: ready && orgMatchesSlug,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const explainFingerprint = useMemo(
    () => (orgMatchesSlug && query.data && !query.data.empty ? cashForecastExplainFingerprint(query.data) : ''),
    [orgMatchesSlug, query.data],
  );
  if (!orgMatchesSlug) return null;
  if (query.isError) {
    return (
      <section className="mt-8">
        <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
      </section>
    );
  }
  if (!query.data || query.data.empty) return null;
  return (
    <CashForecastView
      data={query.data}
      version={explainFingerprint}
      slug={slug}
      includeTaxEstimates={includeTaxEstimates}
      onToggleTaxEstimates={() =>
        setCardToggleState((prev) => ({
          ...(prev.scopeKey === cardScenarioScopeKey
            ? prev
            : {
                scopeKey: cardScenarioScopeKey,
                includeTaxEstimates: true,
                includeProjectInflows: false,
                includeOpenArAp: true,
                includeRecurringAr: true,
                includeScheduledDisbursements: true,
                includeManualItems: true,
              }),
          includeTaxEstimates:
            prev.scopeKey === cardScenarioScopeKey ? !prev.includeTaxEstimates : false,
        }))
      }
      projectsAppEnabled={projectsAppEnabled}
      includeProjectInflows={effectiveIncludeProjectInflows}
      onToggleProjectInflows={() =>
        setCardToggleState((prev) => ({
          ...(prev.scopeKey === cardScenarioScopeKey
            ? prev
            : {
                scopeKey: cardScenarioScopeKey,
                includeTaxEstimates: true,
                includeProjectInflows: false,
                includeOpenArAp: true,
                includeRecurringAr: true,
                includeScheduledDisbursements: true,
                includeManualItems: true,
              }),
          includeProjectInflows:
            prev.scopeKey === cardScenarioScopeKey ? !prev.includeProjectInflows : true,
        }))
      }
      sourceToggles={sourceToggles}
      onToggleSource={(source) =>
        setCardToggleState((prev) => {
          const base =
            prev.scopeKey === cardScenarioScopeKey
              ? prev
              : {
                  scopeKey: cardScenarioScopeKey,
                  includeTaxEstimates: true,
                  includeProjectInflows: false,
                  includeOpenArAp: true,
                  includeRecurringAr: true,
                  includeScheduledDisbursements: true,
                  includeManualItems: true,
                };
          if (source === 'open_ar_ap') return { ...base, includeOpenArAp: !base.includeOpenArAp };
          if (source === 'recurring_ar') return { ...base, includeRecurringAr: !base.includeRecurringAr };
          if (source === 'scheduled_disbursement') {
            return { ...base, includeScheduledDisbursements: !base.includeScheduledDisbursements };
          }
          return { ...base, includeManualItems: !base.includeManualItems };
        })
      }
      scenarioInputs={activeCardScenarioInputs}
      scenarioOpen={activeCardScenarioOpen}
      onScenarioInputsChange={(next) =>
        setCardScenarioState((prev) => ({
          scopeKey: cardScenarioScopeKey,
          inputs: next,
          open: prev.scopeKey === cardScenarioScopeKey ? prev.open : false,
        }))
      }
      onScenarioReset={() =>
        setCardScenarioState((prev) => ({
          scopeKey: cardScenarioScopeKey,
          inputs: { ...DEFAULT_SCENARIO_INPUTS },
          open: prev.scopeKey === cardScenarioScopeKey ? prev.open : false,
        }))
      }
      onScenarioOpenChange={(nextOpen) =>
        setCardScenarioState((prev) => ({
          scopeKey: cardScenarioScopeKey,
          inputs: prev.scopeKey === cardScenarioScopeKey ? prev.inputs : { ...DEFAULT_SCENARIO_INPUTS },
          open: nextOpen,
        }))
      }
    />
  );
}
