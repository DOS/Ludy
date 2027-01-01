// SPDX-License-Identifier: AGPL-3.0-only
// Unified Tax Compliance Calendar & Filing Readiness Hub (/$slug/accounting/tax-calendar; Wave 5A-2, #9887; Refs #9885).
// Works 100% with AI off; with AI on, Ly surfaces an inline domain priority & missing-evidence brief via CoworkerAttribution
// (zero conversational chat drawer or "Ask Ly" buttons per #1210 / DESIGN.md 1.1). Humans confirm mark-done actions.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  isGlobalPack,
  isInternationalRegime,
  vietnamToday,
  type FctCadence,
  type InternationalAccountingRegime,
  type TaxCalendarBriefAction,
  type TaxCalendarHorizon,
  type TaxCalendarHubItem,
  type TaxObligation,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { CsvExportButton } from '../components/finance/csv-export-button.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  CardSkeleton,
  DataTable,
  Empty,
  ErrorText,
  LoadError,
  MoneyText,
  Notice,
  PageCanvas,
  PageHeader,
  TableSkeleton,
} from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { keepEntity } from '../lib/legal-entity-choice.ts';
import { decodeBase64ToBlob } from '../lib/month-end-hub.ts';
import {
  buildGlobalMilestonesCsv,
  buildTaxCalendarCsv,
  complianceCsvFilename,
  computeGlobalComplianceMilestones,
  localCalendarDate,
} from '../lib/tax-calendar-csv.ts';
import {
  TAX_CALENDAR_FILTERS,
  buildTaxCalendarYearOptions,
  computeTaxCalendarKpis,
  filterTaxCalendarItems,
  formatTaxCalendarPeriod,
  isMarkableTaxObligation,
  parseTaxCalendarPeriodYear,
  parseTaxCalendarSearch,
  readinessBadgeVariant,
  resolveObligationDeepLink,
  sortTaxCalendarItems,
  type TaxCalendarDeepLink,
  type TaxCalendarFilter,
} from '../lib/tax-calendar-hub.ts';

function DomainDeepLink({
  target,
  slug,
  className,
  testId,
  ariaLabel,
  children,
}: {
  target: TaxCalendarDeepLink;
  slug: string;
  className?: string | undefined;
  testId?: string | undefined;
  ariaLabel?: string | undefined;
  children: ReactNode;
}) {
  const params = { slug };
  switch (target.kind) {
    case 'vat':
      return (
        <Link to="/$slug/vat" params={params} className={className} data-testid={testId} aria-label={ariaLabel}>
          {children}
        </Link>
      );
    case 'fct':
      return (
        <Link to="/$slug/accounting/fct" params={params} className={className} data-testid={testId} aria-label={ariaLabel}>
          {children}
        </Link>
      );
    case 'risk_control':
      return (
        <Link
          to="/$slug/accounting/risk-control"
          params={params}
          className={className}
          data-testid={testId}
          aria-label={ariaLabel}
        >
          {children}
        </Link>
      );
    case 'month_end_receipts':
      return (
        <Link
          to="/$slug/accounting/month-end"
          params={params}
          hash={target.hash}
          className={className}
          data-testid={testId}
          aria-label={ariaLabel}
        >
          {children}
        </Link>
      );
  }
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
type MonthNum = (typeof MONTHS)[number];

function toMonthKey(month: number): `months.m${MonthNum}` {
  const safe = (month >= 1 && month <= 12 ? Math.trunc(month) : 12) as MonthNum;
  return `months.m${safe}`;
}

function nextFiscalYearEndIso(fiscalYearEndMonth: number, referenceIsoDate: string): string {
  const safeMonth = fiscalYearEndMonth >= 1 && fiscalYearEndMonth <= 12 ? Math.trunc(fiscalYearEndMonth) : 12;
  const yearNum = Number(referenceIsoDate.slice(0, 4)) || new Date().getUTCFullYear();
  const monthNum = Number(referenceIsoDate.slice(5, 7)) || 1;
  const targetYear = safeMonth >= monthNum ? yearNum : yearNum + 1;
  const lastDay = new Date(Date.UTC(targetYear, safeMonth, 0)).getUTCDate();
  const mm = String(safeMonth).padStart(2, '0');
  const dd = String(lastDay).padStart(2, '0');
  return `${targetYear}-${mm}-${dd}`;
}

export function InternationalTaxCalendarView({
  slug,
  countryCode,
  baseCurrency,
  regime,
  fiscalYearEndMonth,
}: {
  slug: string;
  countryCode?: string | null | undefined;
  baseCurrency?: string | null | undefined;
  regime: InternationalAccountingRegime | null;
  fiscalYearEndMonth: number;
}) {
  const t = useTranslations('financeTaxCalendar');
  const tg = useTranslations('globalBooks');
  const f = useFormat();
  const normalizedCountry = (countryCode ?? '').trim().toUpperCase();
  const meta = regime ? ACCOUNTING_STANDARD_META[regime] : null;
  const todayIso = useMemo(() => localCalendarDate(new Date()), []);
  const nextFyeIso = useMemo(
    () => nextFiscalYearEndIso(fiscalYearEndMonth, todayIso),
    [fiscalYearEndMonth, todayIso],
  );
  const milestones = useMemo(
    () => computeGlobalComplianceMilestones({ countryCode: normalizedCountry, fiscalYearEndMonth, todayIso }),
    [normalizedCountry, fiscalYearEndMonth, todayIso],
  );
  const buildMilestonesCsv = () => ({
    filename: complianceCsvFilename(slug, 'compliance-calendar', todayIso),
    csv: buildGlobalMilestonesCsv({
      milestones,
      countryCode: normalizedCountry,
      labels: {
        headers: {
          date: t('csv.headers.date'),
          milestone: t('csv.headers.milestone'),
          basis: t('csv.headers.basis'),
          fiscalYearEnd: t('csv.headers.fiscalYearEnd'),
          country: t('csv.headers.country'),
          note: t('csv.headers.note'),
        },
        title: (id) => t(`intl.milestones.items.${id}.title`),
        note: (id) => t(`intl.milestones.items.${id}.note`),
        basis: (basis) => t(`intl.milestones.basis.${basis}`),
      },
    }),
  });
  const jurisdictionKey =
    normalizedCountry === 'US' ? 'jurisdictionUs' : normalizedCountry === 'GB' ? 'jurisdictionUk' : 'jurisdictionOther';

  return (
    <PageCanvas>
      <PageHeader
        title={t('intl.title')}
        subtitle={t('intl.subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/ledger"
              params={{ slug }}
              search={{ report: 'statements' }}
              className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="intl-tax-calendar-statements-link"
            >
              {t('intl.openStatements')}
            </Link>
            <Link
              to="/$slug/accounting/reports"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="intl-tax-calendar-reports-link"
            >
              {t('intl.openReports')}
            </Link>
            <Link
              to="/$slug/settings/accounting"
              params={{ slug }}
              hash="books-regime"
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="intl-tax-calendar-settings-link"
            >
              {t('intl.openSettings')}
            </Link>
          </div>
        }
      />

      <Card className="accounting-entry-reveal mb-6 p-4 space-y-3" data-testid="intl-tax-calendar-summary">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" className="accounting-status-badge" data-testid="intl-tax-calendar-standard-badge">
            {meta ? meta.displayLabel : t('intl.standardNotConfigured')}
          </Badge>
          {normalizedCountry && (
            <Badge variant="outline" data-testid="intl-tax-calendar-country-badge">
              {normalizedCountry}
            </Badge>
          )}
          {baseCurrency && (
            <Badge variant="outline" className="font-mono text-xs">
              {baseCurrency}
            </Badge>
          )}
        </div>
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-xs text-muted-foreground">{tg('fields.fiscalYearEnd')}</dt>
            <dd className="font-medium text-foreground" data-testid="intl-tax-calendar-fye">
              {tg(toMonthKey(fiscalYearEndMonth))} ({f.date(nextFyeIso)})
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('intl.coaReferenceLabel')}</dt>
            <dd className="font-mono text-xs font-medium text-foreground">
              1000/1010 · 1100 · 2000 · 4000 · 5000
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('intl.filingModeLabel')}</dt>
            <dd className="text-xs text-foreground">{t('intl.filingModeValue')}</dd>
          </div>
        </dl>
        <p className="text-xs text-muted-foreground" data-testid="intl-tax-calendar-jurisdiction-note">
          {t(`intl.${jurisdictionKey}`)}
        </p>
      </Card>

      <section
        aria-labelledby="intl-tax-milestones-heading"
        className="accounting-panel-reveal mb-6 space-y-3"
        data-testid="intl-tax-calendar-milestones"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 id="intl-tax-milestones-heading" className="text-sm font-semibold text-foreground">
              {t('intl.milestones.title')}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('intl.milestones.hint')}</p>
          </div>
          <CsvExportButton
            key={slug}
            label={t('csv.export')}
            ariaLabel={t('csv.exportMilestonesAria')}
            errorText={t('csv.exportFailed')}
            build={buildMilestonesCsv}
            testId="intl-tax-calendar-export-csv"
          />
        </div>
        <Card className="px-4 py-1">
          <ol className="divide-y divide-border">
            {milestones.map((m) => (
              <li
                key={m.id}
                className="flex flex-wrap items-start gap-x-4 gap-y-1 py-3"
                data-testid={`intl-tax-milestone-${m.id}`}
              >
                <time dateTime={m.date} className="w-28 shrink-0 text-sm font-medium tabular-nums text-foreground">
                  {f.date(m.date)}
                </time>
                <div className="min-w-0 flex-1 basis-60 space-y-0.5">
                  <p className="text-sm font-medium text-foreground">{t(`intl.milestones.items.${m.id}.title`)}</p>
                  <p className="text-xs text-muted-foreground">{t(`intl.milestones.items.${m.id}.note`)}</p>
                  {m.fiscalYearEnd && (
                    <p className="text-xs text-subtle-foreground">
                      {t('intl.milestones.fiscalYear', { date: f.date(m.fiscalYearEnd) })}
                    </p>
                  )}
                </div>
                <Badge variant={m.basis === 'typical' ? 'secondary' : 'outline'}>
                  {t(`intl.milestones.basis.${m.basis}`)}
                </Badge>
              </li>
            ))}
          </ol>
        </Card>
      </section>

      <section aria-labelledby="intl-tax-guidance-heading" className="accounting-panel-reveal space-y-3" data-testid="intl-tax-calendar-guidance">
        <h2 id="intl-tax-guidance-heading" className="text-sm font-semibold text-foreground">
          {t('intl.guidanceTitle')}
        </h2>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Card className="flex flex-col justify-between gap-3 p-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">{t('intl.stepCloseTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('intl.stepCloseBody')}</p>
            </div>
            <div>
              <Link
                to="/$slug/ledger"
                params={{ slug }}
                search={{ report: 'trialBalance' }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              >
                {t('intl.stepCloseAction')}
              </Link>
            </div>
          </Card>

          <Card className="flex flex-col justify-between gap-3 p-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">{t('intl.stepIndirectTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('intl.stepIndirectBody')}</p>
            </div>
            <div>
              <Link
                to="/$slug/accounting/reports"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              >
                {t('intl.stepIndirectAction')}
              </Link>
            </div>
          </Card>

          <Card className="flex flex-col justify-between gap-3 p-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">{t('intl.stepStatementsTitle')}</h3>
              <p className="text-xs text-muted-foreground">
                {t('intl.stepStatementsBody', { date: f.date(nextFyeIso) })}
              </p>
            </div>
            <div>
              <Link
                to="/$slug/ledger"
                params={{ slug }}
                search={{ report: 'statements' }}
                className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              >
                {t('intl.stepStatementsAction')}
              </Link>
            </div>
          </Card>

          <Card className="flex flex-col justify-between gap-3 p-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">{t('intl.stepCorporateTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('intl.stepCorporateBody')}</p>
            </div>
            <div>
              <Link
                to="/$slug/settings/accounting"
                params={{ slug }}
                hash="books-regime"
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              >
                {t('intl.stepCorporateAction')}
              </Link>
            </div>
          </Card>
        </div>
      </section>

      <p className="mt-4 text-xs text-subtle-foreground">{t('intl.disclaimer')}</p>
    </PageCanvas>
  );
}

export function TaxCalendarPage() {
  const t = useTranslations('financeTaxCalendar');
  const tt = useTranslations('taxCalendar');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const search = parseTaxCalendarSearch(rawSearch);
  const navigate = useNavigate();
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug) && org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = (orgMatchesSlug && org.data?.baseCurrency) || 'VND';

  // Resolve URL ?legalEntityId= strictly against visible entities in this org; ignore unknown/unauthorized IDs silently (#14316).
  const matchedSearchEntity = search.legalEntityId
    ? entity.entities?.find((e) => e.id.toLowerCase() === search.legalEntityId)
    : undefined;
  const activeEntityId = matchedSearchEntity ? matchedSearchEntity.id : entity.legalEntityId;

  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: activeEntityId ? { legalEntityId: activeEntityId } : {},
    }),
    enabled: isGlobalOrg && entity.ready,
  });

  const today = useMemo(() => vietnamToday(), []);
  const defaultYearOptions = useMemo(() => buildTaxCalendarYearOptions(today), [today]);
  const urlPeriodYear = useMemo(() => parseTaxCalendarPeriodYear(search.period), [search.period]);
  const [horizon, setHorizon] = useState<TaxCalendarHorizon>(() => (urlPeriodYear !== null ? 'year' : '90d'));
  const [year, setYear] = useState<number>(() => urlPeriodYear ?? (defaultYearOptions[1] ?? 2026));
  const [fctCadence, setFctCadence] = useState<FctCadence>('per_occurrence');
  const [filter, setFilter] = useState<TaxCalendarFilter>('all');

  // Sync horizon and year synchronously when ?period= changes across SPA navigations (#14316).
  // Distinguish local clearPeriodSearch() (e.g. changing year dropdown) from external navigation to bare route.
  const [seenSearchPeriod, setSeenSearchPeriod] = useState<string | undefined>(search.period);
  const [localPeriodCleared, setLocalPeriodCleared] = useState(false);
  if (seenSearchPeriod !== search.period) {
    setSeenSearchPeriod(search.period);
    if (urlPeriodYear !== null) {
      setLocalPeriodCleared(false);
      setHorizon('year');
      setYear(urlPeriodYear);
    } else if (localPeriodCleared) {
      setLocalPeriodCleared(false);
    } else {
      setHorizon('90d');
      setYear(defaultYearOptions[1] ?? 2026);
    }
  }

  const yearOptions = useMemo(() => {
    if (defaultYearOptions.includes(year)) return defaultYearOptions;
    return [...defaultYearOptions, year].sort((a, b) => a - b);
  }, [defaultYearOptions, year]);

  const pendingEntity = !entity.ready && search.legalEntityId ? { legalEntityId: search.legalEntityId } : {};
  const clearPeriodSearch = () => {
    if (!search.period) return;
    setLocalPeriodCleared(true);
    void navigate({
      to: '/$slug/accounting/tax-calendar',
      params: { slug },
      search: pendingEntity,
      replace: true,
    });
  };
  useEffect(() => {
    if (!entity.ready || !search.legalEntityId || !orgMatchesSlug) return;
    if (matchedSearchEntity) keepEntity(slug, matchedSearchEntity.id);
    void navigate({
      to: '/$slug/accounting/tax-calendar',
      params: { slug },
      search: search.period ? { period: search.period } : {},
      replace: true,
    });
  }, [entity.ready, search.legalEntityId, orgMatchesSlug, matchedSearchEntity, slug, navigate, search.period]);

  const [downloadingReceiptId, setDownloadingReceiptId] = useState<string | null>(null);
  const [receiptDownloadErr, setReceiptDownloadErr] = useState<string | null>(null);
  const [markNotice, setMarkNotice] = useState<string | null>(null);
  const [markingItemId, setMarkingItemId] = useState<string | null>(null);

  const markNoticeRef = useRef<HTMLDivElement | null>(null);
  const markErrorRef = useRef<HTMLDivElement | null>(null);
  const receiptErrRef = useRef<HTMLDivElement | null>(null);

  const yearSelectId = useId();
  const horizonGroupId = useId();
  const cadenceGroupId = useId();
  const filterGroupId = useId();

  const hubInput = useMemo(
    () => ({
      horizon,
      ...(horizon === 'year' ? { year } : {}),
      fctCadence,
      ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
    }),
    [horizon, year, fctCadence, activeEntityId],
  );

  const hubQuery = useQuery({
    ...orpc.financeTax.taxCalendarHub.queryOptions({ input: hubInput }),
    enabled: entity.ready && !org.isPending && !isGlobalOrg && org.data?.slug === slug,
    staleTime: 60_000,
  });

  const briefInput = useMemo(
    () => ({
      ...hubInput,
      lang: locale as 'vi' | 'en',
    }),
    [hubInput, locale],
  );

  const briefQuery = useQuery({
    ...orpc.financeTax.taxCalendarBrief.queryOptions({ input: briefInput }),
    enabled: entity.ready && !isGlobalOrg && hubQuery.isSuccess,
    staleTime: 60_000,
    retry: false,
  });

  const markDoneMutation = useMutation({
    mutationFn: async (vars: { itemId: string; obligation: TaxObligation; period: string; legalEntityId: string }) => {
      setMarkingItemId(vars.itemId);
      setMarkNotice(null);
      return client.org.markTaxObligation({
        obligation: vars.obligation,
        period: vars.period,
        done: true,
        legalEntityId: vars.legalEntityId,
      });
    },
    onSuccess: async () => {
      setMarkNotice(t('actions.markedDone'));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.financeTax.taxCalendarHub.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeTax.taxCalendarBrief.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.org.overview.key() }),
      ]);
    },
    onSettled: () => {
      setMarkingItemId(null);
    },
  });

  const resetMarkDoneRef = useRef(markDoneMutation.reset);
  resetMarkDoneRef.current = markDoneMutation.reset;

  useEffect(() => {
    setMarkNotice(null);
    setReceiptDownloadErr(null);
    resetMarkDoneRef.current();
  }, [activeEntityId, horizon, year, fctCadence]);

  useEffect(() => {
    if (markNotice && markNoticeRef.current) {
      markNoticeRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      markNoticeRef.current.focus?.({ preventScroll: true });
    }
  }, [markNotice]);

  useEffect(() => {
    if (markDoneMutation.isError && markErrorRef.current) {
      markErrorRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      markErrorRef.current.focus?.({ preventScroll: true });
    }
  }, [markDoneMutation.isError]);

  useEffect(() => {
    if (receiptDownloadErr && receiptErrRef.current) {
      receiptErrRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      receiptErrRef.current.focus?.({ preventScroll: true });
    }
  }, [receiptDownloadErr]);

  const handleDownloadReceipt = async (receiptId: string) => {
    setReceiptDownloadErr(null);
    setDownloadingReceiptId(receiptId);
    try {
      const res = await client.financeMonthEnd.taxFilingReceipts.download({ receiptId });
      const blob = decodeBase64ToBlob(res.contentBase64, res.contentType);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = res.fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      setReceiptDownloadErr(t('actions.downloadReceiptError'));
    } finally {
      setDownloadingReceiptId(null);
    }
  };

  const hub = hubQuery.data;
  const kpis = useMemo(
    () => (hub ? computeTaxCalendarKpis(hub.items, hub.summary) : null),
    [hub],
  );
  const visibleItems = useMemo(
    () => (hub ? sortTaxCalendarItems(filterTaxCalendarItems(hub.items, filter)) : []),
    [hub, filter],
  );

  const buildVnCsv = () => ({
    filename: complianceCsvFilename(slug, 'tax-calendar', hub?.today ?? today),
    csv: buildTaxCalendarCsv({
      items: visibleItems,
      bookCurrency,
      labels: {
        headers: {
          dueDate: t('columns.dueDate'),
          daysLeft: t('csv.headers.daysLeft'),
          obligation: t('columns.obligation'),
          period: t('columns.period'),
          legalBasis: t('csv.headers.legalBasis'),
          deadlineCheck: t('csv.headers.deadlineCheck'),
          estimatedPayable: t('columns.estimatedPayable'),
          currency: t('csv.headers.currency'),
          readiness: t('columns.readiness'),
          filingStatus: t('csv.headers.filingStatus'),
          blockers: t('csv.headers.blockers'),
          warnings: t('csv.headers.warnings'),
          receiptNumber: t('csv.headers.receiptNumber'),
          notes: t('csv.headers.notes'),
        },
        obligation: (item) => t(`obligations.${item.obligation}`),
        period: (item) => formatTaxCalendarPeriod(item.period, locale),
        readiness: (item) => t(`readiness.${item.readiness}`),
        filingStatus: (item) => t(`filingStatus.${item.filingStatus}`),
        unconfirmed: tt('unconfirmedShort'),
      },
    }),
  });

  const brief = briefQuery.data;
  const briefAiUsed = brief?.ai === 'used' && !brief.fallback;

  if (org.isError) {
    return (
      <PageCanvas>
        <LoadError error={org.error} refetch={() => void org.refetch()} isFetching={org.isFetching} />
      </PageCanvas>
    );
  }

  if (org.isPending || org.data?.slug !== slug) {
    return (
      <PageCanvas>
        <p className="sr-only" role="status" aria-live="polite" data-testid="tax-calendar-live-status" />
        <div aria-busy="true" className="accounting-shimmer" data-testid="tax-calendar-org-skeleton">
          <TableSkeleton columns={4} rows={6} rowClassName="min-h-11 py-2" />
        </div>
      </PageCanvas>
    );
  }

  if (isGlobalOrg) {
    if (booksEffective.isError) {
      return (
        <PageCanvas>
          <LoadError
            error={booksEffective.error}
            refetch={() => void booksEffective.refetch()}
            isFetching={booksEffective.isFetching}
          />
        </PageCanvas>
      );
    }
    if (!entity.ready || booksEffective.isPending) {
      return (
        <PageCanvas>
          <p className="sr-only" role="status" aria-live="polite" data-testid="tax-calendar-live-status" />
          <div aria-busy="true" className="accounting-shimmer" data-testid="tax-calendar-org-skeleton">
            <TableSkeleton columns={4} rows={6} rowClassName="min-h-11 py-2" />
          </div>
        </PageCanvas>
      );
    }
    const activeIntlRegime: InternationalAccountingRegime | null =
      booksEffective.data && isInternationalRegime(booksEffective.data.regime)
        ? booksEffective.data.regime
        : null;
    const fyEndMonth =
      booksEffective.data?.fiscalYearEndMonth ??
      (activeIntlRegime ? ACCOUNTING_STANDARD_META[activeIntlRegime].defaultFiscalYearEndMonth : 12);
    return (
      <InternationalTaxCalendarView
        slug={slug}
        countryCode={org.data?.countryCode ?? booksEffective.data?.countryPreset.countryCode}
        baseCurrency={org.data?.baseCurrency ?? booksEffective.data?.countryPreset.defaultCurrency}
        regime={activeIntlRegime}
        fiscalYearEndMonth={fyEndMonth}
      />
    );
  }

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/vat"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="tax-calendar-quick-vat"
            >
              {t('quickLinks.vat')}
            </Link>
            <Link
              to="/$slug/accounting/fct"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="tax-calendar-quick-fct"
            >
              {t('quickLinks.fct')}
            </Link>
            <Link
              to="/$slug/accounting/month-end"
              params={{ slug }}
              hash="receipts"
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="tax-calendar-quick-receipts"
            >
              {t('quickLinks.receipts')}
            </Link>
            <Link
              to="/$slug/accounting/risk-control"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="tax-calendar-quick-risk"
            >
              {t('quickLinks.riskControl')}
            </Link>
          </div>
        }
      />

      {/* Horizon & FCT Cadence Controls */}
      <Card className="mb-6 p-4" data-testid="tax-calendar-controls">
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1.5">
            <span id={horizonGroupId} className="text-xs font-medium text-muted-foreground">
              {t('controls.horizonLabel')}
            </span>
            <div role="group" aria-labelledby={horizonGroupId} className="inline-flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={horizon === '90d' ? 'default' : 'outline'}
                aria-pressed={horizon === '90d'}
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  setHorizon('90d');
                  clearPeriodSearch();
                }}
                data-testid="tax-calendar-horizon-90d"
              >
                {t('controls.horizon90d')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={horizon === 'year' ? 'default' : 'outline'}
                aria-pressed={horizon === 'year'}
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setHorizon('year')}
                data-testid="tax-calendar-horizon-year"
              >
                {t('controls.horizonYear')}
              </Button>
            </div>
          </div>

          {horizon === 'year' && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={yearSelectId} className="text-xs font-medium text-muted-foreground">
                {t('controls.yearLabel')}
              </label>
              <NativeSelect
                id={yearSelectId}
                value={String(year)}
                onChange={(e) => {
                  setYear(Number(e.target.value));
                  clearPeriodSearch();
                }}
                className="min-h-11 pointer-coarse:min-h-11"
                data-testid="tax-calendar-year-select"
              >
                {yearOptions.map((y) => (
                  <NativeSelectOption key={y} value={String(y)}>
                    {String(y)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <span id={cadenceGroupId} className="text-xs font-medium text-muted-foreground">
              {t('controls.fctCadenceLabel')}
            </span>
            <div role="group" aria-labelledby={cadenceGroupId} className="inline-flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={fctCadence === 'per_occurrence' ? 'default' : 'outline'}
                aria-pressed={fctCadence === 'per_occurrence'}
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setFctCadence('per_occurrence')}
                data-testid="tax-calendar-fct-per-occurrence"
              >
                {t('controls.fctPerOccurrence')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={fctCadence === 'monthly' ? 'default' : 'outline'}
                aria-pressed={fctCadence === 'monthly'}
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setFctCadence('monthly')}
                data-testid="tax-calendar-fct-monthly"
              >
                {t('controls.fctMonthly')}
              </Button>
            </div>
          </div>

          {hub && (
            <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="tabular-nums" data-testid="tax-calendar-range">
                {t('controls.rangeSummary', { from: f.date(hub.from), to: f.date(hub.to) })}
              </span>
            </div>
          )}
        </div>
      </Card>

      {markNotice && (
        <div ref={markNoticeRef} tabIndex={-1} className="accounting-panel-reveal mb-4 outline-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" role="status" aria-live="polite">
          <Notice>{markNotice}</Notice>
        </div>
      )}
      {markDoneMutation.isError && (
        <div ref={markErrorRef} tabIndex={-1} className="accounting-panel-reveal mb-4 outline-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" role="alert">
          <ErrorText>{errorMessage(markDoneMutation.error)}</ErrorText>
        </div>
      )}
      {receiptDownloadErr && (
        <div ref={receiptErrRef} tabIndex={-1} className="accounting-panel-reveal mb-4 outline-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" role="alert">
          <ErrorText>{receiptDownloadErr}</ErrorText>
        </div>
      )}

      {hubQuery.isError ? (
        <LoadError
          error={hubQuery.error}
          refetch={() => void hubQuery.refetch()}
          isFetching={hubQuery.isFetching}
        />
      ) : hubQuery.isPending || !hub || !kpis ? (
        // The KPI strip, the filter row (it wraps on a phone) and the table, near the heights they load into. The brief is
        // not held: it is optional and loads after the hub.
        <>
          <p className="sr-only" role="status" aria-live="polite" data-testid="tax-calendar-live-status" />
          <div className="accounting-shimmer" data-testid="tax-calendar-skeleton">
            <StatStrip columns={4} className="mb-6">
              {[0, 1, 2, 3].map((i) => (
                <CardSkeleton key={i} className="min-h-[110px]" />
              ))}
            </StatStrip>
            <div className="mb-4 min-h-[172px] sm:min-h-[94px] lg:min-h-11" aria-hidden="true" />
            <TableSkeleton columns={6} rows={6} rowClassName="min-h-15 py-2" />
          </div>
        </>
      ) : (
        <>
          {/* Top 4 StatStrip KPIs */}
          <StatStrip columns={4} className="accounting-entry-reveal mb-6" data-testid="tax-calendar-kpis">
            <StatCard
              label={t('kpi.overdue')}
              value={
                <span className={cn('tabular-nums', kpis.overdueCount > 0 && 'text-destructive')}>
                  {String(kpis.overdueCount)}
                </span>
              }
              hint={kpis.overdueCount > 0 ? t('kpi.overdueHintAction') : t('kpi.overdueHintClean')}
              active={filter === 'overdue'}
              onClick={() => setFilter((cur) => (cur === 'overdue' ? 'all' : 'overdue'))}
              className="accounting-card-hover"
              data-testid="tax-calendar-kpi-overdue"
            />
            <StatCard
              label={t('kpi.dueWithin10d')}
              value={
                <span className={cn('tabular-nums', kpis.dueWithin10dCount > 0 && 'text-warning')}>
                  {String(kpis.dueWithin10dCount)}
                </span>
              }
              hint={t('kpi.dueWithin10dHint')}
              active={filter === 'due_10d'}
              onClick={() => setFilter((cur) => (cur === 'due_10d' ? 'all' : 'due_10d'))}
              className="accounting-card-hover"
              data-testid="tax-calendar-kpi-due10d"
            />
            <StatCard
              label={t('kpi.estimatedPayable')}
              value={
                <MoneyText className="text-base sm:text-xl lg:text-2xl">
                  {f.money(kpis.estimatedPayableVnd, bookCurrency)}
                </MoneyText>
              }
              hint={
                hub.summary.fctOpenCount > 0
                  ? t('kpi.estimatedPayableFctHint', { amount: f.money(hub.summary.estimatedFctOutflowVnd, bookCurrency) })
                  : t('kpi.estimatedPayableHint')
              }
              className="min-w-0"
              data-testid="tax-calendar-kpi-payable"
            />
            <StatCard
              label={t('kpi.receiptsArchived')}
              value={<span className="tabular-nums">{String(kpis.receiptsArchivedCount)}</span>}
              hint={t('kpi.receiptsArchivedHint', { total: String(hub.summary.totalItems) })}
              active={filter === 'archived'}
              onClick={() => setFilter((cur) => (cur === 'archived' ? 'all' : 'archived'))}
              className="accounting-card-hover"
              data-testid="tax-calendar-kpi-receipts"
            />
          </StatStrip>

          {/* Inline Ly Priority & Missing-Evidence Brief (domain CoworkerAttribution card only; zero chat buttons per #1210) */}
          {brief && (
            <ProposalSurface
              as="section"
              proposed={briefAiUsed}
              className="accounting-panel-reveal mb-6"
              data-testid="tax-calendar-ly-brief"
              data-ai-mode={briefAiUsed ? 'ai' : 'fallback'}
            >
              <CoworkerAttribution
                coworker="finance"
                title={t('brief.title')}
                titleAs="h2"
                badgeLabel={briefAiUsed ? t('brief.aiBadge') : t('brief.fallbackBadge')}
                badgeVariant={briefAiUsed ? 'proposal' : 'secondary'}
                source={briefAiUsed ? t('brief.sourceAi') : t('brief.sourceFallback')}
                tag={briefAiUsed ? 'ai' : 'rule'}
              />
              <p className="mt-2.5 text-sm leading-relaxed text-foreground" data-testid="tax-calendar-brief-summary">
                {brief.summary}
              </p>
              <div className="mt-3 border-t border-border/70 pt-3">
                <p className="text-xs font-medium text-muted-foreground">{t('brief.topActionsTitle')}</p>
                <ol className="mt-1.5 space-y-2">
                  {brief.topActions.map((action: TaxCalendarBriefAction, idx: number) => {
                    const matchedItem = hub.items.find(
                      (it) => it.obligation === action.obligation && it.period === action.period,
                    );
                    const target = resolveObligationDeepLink(action.obligation, {
                      blockerCount: matchedItem?.blockerCount,
                    });
                    const obLabel = t(`obligations.${action.obligation}`);
                    const periodStr = formatTaxCalendarPeriod(action.period, locale);
                    return (
                      <li
                        key={`${action.obligation}:${action.period}:${idx}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-sm"
                        data-testid={`tax-calendar-brief-action-${idx}`}
                      >
                        <div className="min-w-0 flex-1">
                          <span className="mr-2 font-mono text-xs font-semibold text-muted-foreground tabular-nums">
                            {idx + 1}.
                          </span>
                          <span className="font-medium text-foreground">
                            {obLabel} ({periodStr})
                          </span>
                          <span className="text-muted-foreground">: {action.reason}</span>
                        </div>
                        <DomainDeepLink
                          target={target}
                          slug={slug}
                          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 shrink-0 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
                          testId={`tax-calendar-brief-link-${idx}`}
                          ariaLabel={`${t(`deepLinkLabel.${target.kind}`)}: ${obLabel} (${periodStr})`}
                        >
                          {t(`deepLinkLabel.${target.kind}`)}
                        </DomainDeepLink>
                      </li>
                    );
                  })}
                </ol>
              </div>
            </ProposalSurface>
          )}

          {/* Filter Strip */}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div role="group" aria-labelledby={filterGroupId} className="flex flex-wrap items-center gap-1.5">
              <span id={filterGroupId} className="sr-only">
                {t('filters.groupLabel')}
              </span>
              {TAX_CALENDAR_FILTERS.map((key) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={filter === key ? 'default' : 'outline'}
                  aria-pressed={filter === key}
                  className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setFilter(key)}
                  data-testid={`tax-calendar-filter-${key}`}
                >
                  {t(`filters.${key}`)}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted-foreground tabular-nums" role="status" aria-live="polite" data-testid="tax-calendar-row-count">
                {t('table.showingCount', { shown: String(visibleItems.length), total: String(hub.items.length) })}
              </p>
              <CsvExportButton
                key={hub.legalEntityId}
                label={t('csv.export')}
                ariaLabel={t('csv.exportCalendarAria')}
                errorText={t('csv.exportFailed')}
                build={buildVnCsv}
                disabled={visibleItems.length === 0}
                testId="tax-calendar-export-csv"
              />
            </div>
          </div>

          {/* Readiness Table (stacked mobile cards on 360px-390px via DataTable stacked) */}
          {visibleItems.length === 0 ? (
            <Empty title={t('empty.title')} hint={t('empty.hint')} />
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
            <DataTable
              stacked
              head={[
                t('columns.dueDate'),
                t('columns.obligation'),
                t('columns.period'),
                t('columns.estimatedPayable'),
                t('columns.readiness'),
                t('columns.actions'),
              ]}
              numeric={[3]}
            >
              {visibleItems.map((item: TaxCalendarHubItem) => {
                const obLabel = t(`obligations.${item.obligation}`);
                const periodStr = formatTaxCalendarPeriod(item.period, locale);
                const deepLink = resolveObligationDeepLink(item.obligation, {
                  blockerCount: item.blockerCount,
                });
                const canMarkNow =
                  item.canMark && !item.doneMarked && isMarkableTaxObligation(item.obligation);

                return (
                  <TableRow key={item.id} data-testid={`tax-calendar-row-${item.id}`}>
                    <TableCell data-label={t('columns.dueDate')}>
                      <div className="space-y-1">
                        <p className="font-medium tabular-nums text-foreground">{f.date(item.dueDate)}</p>
                        {item.doneMarked || item.filingStatus !== 'not_filed' ? (
                          <span className="inline-block text-xs text-muted-foreground">
                            {t(`filingStatus.${item.filingStatus}`)}
                          </span>
                        ) : item.overdue ? (
                          <Badge variant="destructive" className="accounting-status-badge tabular-nums">
                            {tt('overdue', { days: Math.abs(item.daysLeft) })}
                          </Badge>
                        ) : (
                          <span
                            className={cn(
                              'inline-block text-xs tabular-nums',
                              item.daysLeft <= 10 ? 'font-medium text-warning' : 'text-muted-foreground',
                            )}
                          >
                            {tt('daysLeft', { days: item.daysLeft })}
                          </span>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('columns.obligation')}>
                      <div className="space-y-1">
                        <p className="font-medium text-foreground">{obLabel}</p>
                        <p className="text-xs text-subtle-foreground">{item.legalBasis}</p>
                        {item.fctMeta && (
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {t('table.fctMetaLine', {
                              count: String(item.fctMeta.assessmentCount),
                              posted: String(item.fctMeta.postedCount),
                              draft: String(item.fctMeta.draftCount),
                              eventDate: f.date(item.fctMeta.eventDate),
                            })}
                          </p>
                        )}
                        {!item.confirmed && (
                          <p className="text-xs text-subtle-foreground">{tt('unconfirmedShort')}</p>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('columns.period')} className="tabular-nums text-muted-foreground">
                      {periodStr}
                    </TableCell>

                    <TableCell data-label={t('columns.estimatedPayable')} className="text-right tabular-nums">
                      {item.estimatedAmountVnd !== null ? (
                        <MoneyText>{f.money(item.estimatedAmountVnd, bookCurrency)}</MoneyText>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </TableCell>

                    <TableCell data-label={t('columns.readiness')}>
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={readinessBadgeVariant(item.readiness)}
                            className="accounting-status-badge"
                            data-testid={`tax-calendar-readiness-${item.id}`}
                          >
                            {t(`readiness.${item.readiness}`)}
                          </Badge>
                          {item.blockerCount > 0 && (
                            <Badge variant="destructive" className="tabular-nums">
                              {t('table.blockerBadge', { count: String(item.blockerCount) })}
                            </Badge>
                          )}
                          {item.attentionCount > 0 && (
                            <Badge variant="secondary" className="tabular-nums">
                              {t('table.attentionBadge', { count: String(item.attentionCount) })}
                            </Badge>
                          )}
                        </div>
                        {item.readinessNotes.length > 0 && (
                          <ul className="space-y-0.5 text-xs text-muted-foreground">
                            {item.readinessNotes.map((note, idx) => (
                              <li key={idx}>{note}</li>
                            ))}
                          </ul>
                        )}
                        {item.receipt && (
                          <p className="text-xs text-subtle-foreground tabular-nums">
                            {t('table.receiptSubmittedOn', { date: f.date(item.receipt.submittedOn) })}
                            {item.receipt.receiptNumber ? ` · #${item.receipt.receiptNumber}` : ''}
                          </p>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('columns.actions')}>
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {item.receipt && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            loading={downloadingReceiptId === item.receipt.id}
                            onClick={() => void handleDownloadReceipt(item.receipt!.id)}
                            aria-label={`${t('actions.downloadReceipt')}: ${obLabel} (${periodStr})`}
                            data-testid={`tax-calendar-download-receipt-${item.id}`}
                          >
                            <NavIcon name="portalList" className="mr-1.5 size-4" aria-hidden="true" />
                            {t('actions.downloadReceipt')}
                          </Button>
                        )}

                        {canMarkNow && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={markDoneMutation.isPending}
                            loading={markingItemId === item.id && markDoneMutation.isPending}
                            onClick={() =>
                              markDoneMutation.mutate({
                                itemId: item.id,
                                obligation: item.obligation as TaxObligation,
                                period: item.period,
                                legalEntityId: hub.legalEntityId,
                              })
                            }
                            aria-label={`${tt('markDone')}: ${obLabel} (${periodStr})`}
                            data-testid={`tax-calendar-mark-done-${item.id}`}
                          >
                            {tt('markDone')}
                          </Button>
                        )}

                        <DomainDeepLink
                          target={deepLink}
                          slug={slug}
                          className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
                          testId={`tax-calendar-open-${item.id}`}
                          ariaLabel={`${t(`deepLinkLabel.${deepLink.kind}`)}: ${obLabel} (${periodStr})`}
                        >
                          {t(`deepLinkLabel.${deepLink.kind}`)}
                        </DomainDeepLink>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
            </div>
          )}

          {/* Legal & Truncation Footer Notes */}
          <div className="mt-4 space-y-1.5 text-xs text-subtle-foreground">
            {hub.truncated && (
              <p className="font-medium text-warning" role="status" aria-live="polite" data-testid="tax-calendar-truncated">
                {t('table.truncated')}
              </p>
            )}
            <p>{tt('unconfirmed')}</p>
          </div>
        </>
      )}
    </PageCanvas>
  );
}
