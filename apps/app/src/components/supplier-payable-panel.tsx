// SPDX-License-Identifier: AGPL-3.0-only
// The received invoices that can be asked for payment (#3113 S4b, #3701; AP Cash-Out Planner #12691), for owners and admins, above the approved payments of the vendors page. Code decides what is listed
// (finance.supplier_payment.payable: purchases that are not voided and have no payment or request yet); each row names the supplier, the invoice and the amount, never a bank number. "Ask to pay" sends
// the ordinary request for approval (finance.supplier_payment.record, through inbox.request): the server builds it from the invoice and the supplier's one active account, and a person approves in
// the Inbox. A supplier with no account, or several, shows what to do first instead of a button; an account changed in the last 30 days is prominently badged with the 24-hour hold rule. Ludy moves no
// money. The planner, readiness filters, early-payment discount what-if simulator, and formula-safe CSV export work 100% deterministically with AI off; above the list sits the optional one-line finance
// coworker summary (S4c) that is left out when there is no model or the text was refused.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { isGlobalPack, type SupplierPayable } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isServerRefusal } from '../lib/errors.ts';
import {
  EARLY_DISCOUNT_PRESETS,
  SUPPLIER_PAYABLE_READINESS_FILTERS,
  buildSupplierPayablesPlanCsv,
  computeSelectedCashOutPlan,
  downloadSupplierPlannerCsv,
  filterSupplierPayables,
  summarizeSupplierPayables,
  supplierPayablesPlanCsvFilename,
  type SupplierPayableReadinessFilter,
} from '../lib/supplier-payment-planner.ts';

// What a request changes: the list of invoices to pay, the payments, the Inbox. A server refusal changes nothing; a lost response may have made the request, so that case reconciles.
const refresh = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
  ]);

function Row({
  item,
  suggested,
  selected,
  onSelectChange,
  onAsked,
}: {
  item: SupplierPayable;
  suggested: boolean;
  selected: boolean;
  onSelectChange: (id: string, checked: boolean) => void;
  onAsked: (id: string, proposalId: string) => void;
}) {
  const t = useTranslations('vendors.payable');
  const tp = useTranslations('vendors.payable.planner');
  const f = useFormat();
  const [open, setOpen] = useState(false);
  // One key per request, renewed once it succeeds: a retry returns the same proposal, but a new request after the approver rejected the first one must not replay it.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const ask = useMutation({
    mutationFn: () =>
      client.inbox.request({
        command: 'finance.supplier_payment.record',
        idempotencyKey,
        input: { purchaseDocumentId: item.purchaseDocumentId },
      }),
    onSuccess: (data) => {
      setIdempotencyKey(crypto.randomUUID());
      onAsked(item.purchaseDocumentId, data.proposalId);
    },
    // A refusal that says the invoice's state moved (409: asked by someone else, paid, no account any more) is a reason to reload the list; any other server refusal changes nothing.
    onSettled: (_data, error) => {
      if (!isServerRefusal(error) || (error as { status?: number }).status === 409) void refresh();
    },
  });
  return (
    <li className="py-3 text-sm" data-testid="supplier-payable-row">
      <div className="flex flex-wrap items-center gap-2">
        <Checkbox
          checked={selected}
          onCheckedChange={(on) => onSelectChange(item.purchaseDocumentId, on === true)}
          aria-label={tp('selectRowAria', { name: item.partyName, number: item.invoiceNumber })}
          data-testid="supplier-payable-select"
        />
        <span className="font-medium text-foreground break-words">{item.partyName}</span>
        <span className="text-muted-foreground">
          {t('invoice', { number: item.invoiceNumber, date: f.date(item.invoiceDate) })}
        </span>
        {suggested && (
          <Badge variant="secondary" data-testid="supplier-payable-first">
            {t('first')}
          </Badge>
        )}
        <span className="ml-auto font-medium tabular-nums">{f.money(item.amount, item.currency)}</span>
      </div>
      {item.accountChangedOn !== null && (
        <div
          className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          data-testid="supplier-payable-changed"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="destructive" data-testid="supplier-payable-changed-badge">
              {tp('changedBadge', { date: f.date(item.accountChangedOn) })}
            </Badge>
            <span>{t('changed', { date: f.date(item.accountChangedOn) })}</span>
          </div>
          <p className="mt-1 text-xs text-destructive/90" data-testid="supplier-payable-changed-hold-rule">
            {tp('changedHoldRule')}
          </p>
        </div>
      )}
      {item.account === 'none' && <p className="mt-1 text-xs text-muted-foreground">{t('noAccount')}</p>}
      {item.account === 'many' && <p className="mt-1 text-xs text-muted-foreground">{t('manyAccounts')}</p>}
      {item.account === 'ready' && !open && (
        <div className="mt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setOpen(true)}
            aria-label={t('askOf', { name: item.partyName, number: item.invoiceNumber })}
            data-testid="supplier-payable-open"
          >
            {t('ask')}
          </Button>
        </div>
      )}
      {item.account === 'ready' && open && (
        <form
          className="mt-2 space-y-2"
          data-testid="supplier-payable-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ask.isPending) ask.mutate();
          }}
        >
          <p className="text-foreground">{t('confirm')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              loading={ask.isPending}
              data-testid="supplier-payable-send"
            >
              {t('send')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setOpen(false)}
            >
              {t('cancel')}
            </Button>
          </div>
        </form>
      )}
      {ask.error && (
        <p className="mt-2 text-destructive" role="alert" data-testid="supplier-payable-refusal">
          {errorMessage(ask.error)}
        </p>
      )}
    </li>
  );
}

export function SupplierPayablePanel({
  slug,
  legalEntityId,
}: {
  slug: string;
  legalEntityId?: string | undefined;
}) {
  const t = useTranslations('vendors.payable');
  const tp = useTranslations('vendors.payable.planner');
  const tpPayments = useTranslations('vendors.payments');
  const searchInputId = useId();
  const discountInputId = useId();
  const discountErrorId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never display or export rows from a previous tenant across an org switch.
  const orgMatchesSlug = org.data?.slug === undefined || org.data.slug === slug;
  const isGlobalOrg = Boolean(orgMatchesSlug && org.data && isGlobalPack(org.data));
  const preferredCurrency =
    orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : undefined;

  const [asked, setAsked] = useState<Record<string, { item: SupplierPayable; proposalId: string }>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [readinessFilter, setReadinessFilter] = useState<SupplierPayableReadinessFilter>('all');
  const [currencyFilter, setCurrencyFilter] = useState<string>('ALL');
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [discountPctInput, setDiscountPctInput] = useState('0');
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId }));

  if (seenScope.slug !== slug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug, legalEntityId });
    setAsked({});
    setSearchQuery('');
    setReadinessFilter('all');
    setCurrencyFilter('ALL');
    setSelectedIds(new Set());
    setDiscountPctInput('0');
    setExportedCount(null);
  }

  const list = useQuery({
    ...orpc.supplierPayment.payable.queryOptions({ input: {} }),
    enabled: orgMatchesSlug,
  });
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const items = useMemo(
    () => (orgMatchesSlug ? (list.data?.items ?? []) : []),
    [orgMatchesSlug, list.data?.items],
  );
  const waiting = orgMatchesSlug && items.length > 0;
  // Not refetched on window focus: a model call costs, and the answer is kept on the server for a while by its facts.
  const line = useQuery({
    ...orpc.supplierPayment.payableLine.queryOptions({ input: { lang } }),
    enabled: waiting,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const f = useFormat();
  const rows = useMemo(
    () => items.filter((i) => !asked[i.purchaseDocumentId]),
    [items, asked],
  );
  const activeSelectedIds = useMemo(() => {
    if (selectedIds.size === 0) return selectedIds;
    const valid = new Set(rows.map((r) => r.purchaseDocumentId));
    const pruned = new Set<string>();
    for (const id of selectedIds) {
      if (valid.has(id)) pruned.add(id);
    }
    return pruned;
  }, [rows, selectedIds]);

  const summary = useMemo(
    () => summarizeSupplierPayables(rows, preferredCurrency),
    [rows, preferredCurrency],
  );
  const effectiveCurrencyFilter =
    currencyFilter !== 'ALL' && summary.currencies.includes(currencyFilter)
      ? currencyFilter
      : 'ALL';
  const filteredRows = useMemo(
    () =>
      filterSupplierPayables(rows, {
        query: searchQuery,
        readiness: readinessFilter,
        currency: effectiveCurrencyFilter,
      }),
    [rows, searchQuery, readinessFilter, effectiveCurrencyFilter],
  );
  const cashOutPlan = useMemo(
    () => computeSelectedCashOutPlan(rows, activeSelectedIds, discountPctInput, preferredCurrency),
    [rows, activeSelectedIds, discountPctInput, preferredCurrency],
  );

  // The facts are summed by the server from this same list; a sentence belongs to the facts it was written from, so after the list changes (an invoice asked for) an older answer is not shown beside it.
  const answer =
    orgMatchesSlug && line.data && line.data.facts && line.data.facts.invoices === items.length
      ? line.data
      : null;
  const facts = answer?.facts ?? null;
  const suggestedId = facts?.suggestedPurchaseDocumentId ?? null;
  const requests = Object.values(asked);
  const visible = orgMatchesSlug && (rows.length > 0 || requests.length > 0);
  // The Home action "Trả nhà cung cấp" links here (#supplier-payable): the invoices to pay arrive after the page opens, so the panel brings itself into view and takes the focus when it shows for that link (lean nav F10, #4800).
  // When nothing waits to be paid, that link still gets its answer, once the list has been read: the panel says so, and is otherwise absent.
  const linked = typeof window !== 'undefined' && window.location?.hash === '#supplier-payable';
  const none = orgMatchesSlug && !visible && linked && list.data !== undefined;
  const shown = visible || none;

  useEffect(() => {
    if (!shown || typeof window === 'undefined' || window.location?.hash !== '#supplier-payable') return;
    const section = document.getElementById('supplier-payable');
    section?.scrollIntoView({ block: 'start' });
    section?.focus({ preventScroll: true });
  }, [shown]);

  if (!orgMatchesSlug) return null;

  if (none) {
    return (
      <section
        id="supplier-payable"
        tabIndex={-1}
        className="mb-6 scroll-mt-20 rounded-md border border-border p-4 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none print:hidden"
        aria-label={t('title')}
        data-testid="supplier-payable-none"
      >
        <h2 className="mb-1 text-sm font-semibold">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('none')}</p>
      </section>
    );
  }
  // A list that could not be read is not an empty one: say so and offer the retry (DESIGN.md 5.3).
  if (!visible && list.error && !list.data)
    return (
      <div className="mb-6">
        <LoadError error={list.error} refetch={() => list.refetch()} isFetching={list.isFetching} />
      </div>
    );
  if (!visible) return null;

  const hasActiveFilters =
    searchQuery.trim() !== '' || readinessFilter !== 'all' || effectiveCurrencyFilter !== 'ALL';
  const readyVisibleIds = filteredRows
    .filter((item) => item.account === 'ready')
    .map((item) => item.purchaseDocumentId);

  const handleToggleSelect = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
    setExportedCount(null);
  };

  const handleSelectAllReady = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of readyVisibleIds) next.add(id);
      return next;
    });
    setExportedCount(null);
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
    setExportedCount(null);
  };

  const handleClearFilters = () => {
    setSearchQuery('');
    setReadinessFilter('all');
    setCurrencyFilter('ALL');
    setExportedCount(null);
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug) return;
    // Evaluate synchronously against the live input element value so there is zero deferred-query lag.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    const liveRows = filterSupplierPayables(rows, {
      query: liveQuery,
      readiness: readinessFilter,
      currency: effectiveCurrencyFilter,
    });
    if (liveRows.length === 0) return;

    const csv = buildSupplierPayablesPlanCsv({
      items: liveRows,
      selectedIds: activeSelectedIds,
      discountPctRaw: discountPctInput,
      hasMore: Boolean(list.data?.more),
      loadedTotal: items.length,
      labels: {
        headers: {
          supplier: tp('csvHeaders.supplier'),
          invoiceNumber: tp('csvHeaders.invoiceNumber'),
          invoiceDate: tp('csvHeaders.invoiceDate'),
          currency: tp('csvHeaders.currency'),
          amount: tp('csvHeaders.amount'),
          earlyDiscountPct: tp('csvHeaders.earlyDiscountPct'),
          discountSavings: tp('csvHeaders.discountSavings'),
          netCashOut: tp('csvHeaders.netCashOut'),
          readiness: tp('csvHeaders.readiness'),
          accountChangedOn: tp('csvHeaders.accountChangedOn'),
          selected: tp('csvHeaders.selected'),
        },
        readiness: {
          ready: tp('readiness.ready'),
          account_changed_hold: tp('readiness.account_changed_hold'),
          missing_account: tp('readiness.missing_account'),
          multi_account: tp('readiness.multi_account'),
        },
        yes: tp('csvYes'),
        no: tp('csvNo'),
        unnamedSupplier: tpPayments('vietqr.supplierLabel'),
        truncatedRowLabel: tp('csvTruncatedLabel'),
        truncatedDetail: (count) => tp('csvTruncatedDetail', { count: String(count) }),
      },
    });
    const filename = supplierPayablesPlanCsvFilename({
      orgSlug: slug,
      readiness: readinessFilter,
      currency: effectiveCurrencyFilter,
      partial: Boolean(list.data?.more),
    });
    if (downloadSupplierPlannerCsv(filename, csv)) {
      setExportedCount(liveRows.length);
    }
  };

  const isTruncated = Boolean(list.data?.more);
  const csvButtonLabel = isTruncated ? tp('exportCsvPartial') : tp('exportCsv');
  const csvButtonAria = isTruncated
    ? tp('exportCsvPartialAria', {
        count: String(filteredRows.length),
        total: String(items.length),
      })
    : tp('exportCsvAria', { count: String(filteredRows.length) });
  const scopeKey = `${slug}:${legalEntityId ?? ''}`;

  return (
    // The anchor of the Home action "Trả nhà cung cấp" (lean nav F10, #4800): the link lands here, focused, with the invoices to pay.
    <section
      id="supplier-payable"
      tabIndex={-1}
      className="mb-6 scroll-mt-20 rounded-md border border-border p-4 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none print:hidden"
      aria-label={t('title')}
      data-testid="supplier-payable"
    >
      <p className="sr-only" role="status" aria-live="polite" data-testid="supplier-payable-live-status">
        {exportedCount !== null ? tp('exportedCsvStatus', { count: String(exportedCount) }) : ''}
      </p>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{t('title')}</h2>
        {rows.length > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={filteredRows.length === 0}
            aria-label={csvButtonAria}
            onClick={handleExportCsv}
            data-testid="supplier-payable-export-csv"
          >
            {csvButtonLabel}
          </Button>
        )}
      </div>
      <p className="mb-3 text-sm text-muted-foreground" data-testid="supplier-payable-hint">
        {isGlobalOrg ? tp('hintGlobal') : t('hint')}
      </p>
      {facts && (
        <div className="mb-3 text-sm" data-testid="supplier-payable-line">
          <p className="text-foreground" data-testid="supplier-payable-line-facts">
            {t('lineFacts', {
              count: String(facts.invoices),
              total: f.money(facts.total),
              date: f.date(facts.oldestDate),
            })}
            {facts.onChangedAccount > 0 &&
              ` - ${t('lineChanged', { count: String(facts.onChangedAccount) })}`}
          </p>
          {line.data?.ai === 'used' && line.data.text && (
            <p className="mt-1 text-muted-foreground" data-testid="supplier-payable-line-text">
              {line.data.text}
            </p>
          )}
          {(line.data?.ai === 'busy' ||
            line.data?.ai === 'budget' ||
            line.data?.ai === 'failed') && (
            <p className="mt-1 text-subtle-foreground" data-testid="supplier-payable-line-ai-state">
              {t(`lineAi.${line.data.ai}`)}
            </p>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <div className="mb-3 space-y-3" data-testid="supplier-payable-planner">
          <section
            aria-label={tp('kpiLabel')}
            className="rounded-lg border border-border bg-muted/25 px-3 py-2.5"
            data-testid="supplier-payable-kpi-strip"
          >
            <dl className="flex flex-wrap items-baseline gap-x-5 gap-y-2">
              <div className="flex items-baseline gap-1.5">
                <dt className="text-xs text-subtle-foreground">{tp('kpiBills')}</dt>
                <dd
                  className="text-sm font-semibold text-foreground tabular-nums"
                  data-testid="supplier-payable-kpi-bills"
                >
                  {f.number(summary.totalCount)}
                </dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-xs text-subtle-foreground">{tp('kpiSuppliers')}</dt>
                <dd
                  className="text-sm font-semibold text-foreground tabular-nums"
                  data-testid="supplier-payable-kpi-suppliers"
                >
                  {f.number(summary.supplierCount)}
                </dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-xs text-subtle-foreground">{tp('kpiReady')}</dt>
                <dd
                  className="text-sm font-semibold text-foreground tabular-nums"
                  data-testid="supplier-payable-kpi-ready"
                >
                  {f.number(summary.countsByReadiness.ready)}
                </dd>
              </div>
              {summary.changedAccountCount > 0 && (
                <div className="flex items-baseline gap-1.5">
                  <dt className="text-xs text-destructive">{tp('kpiChangedHold')}</dt>
                  <dd
                    className="text-sm font-semibold text-destructive tabular-nums"
                    data-testid="supplier-payable-kpi-changed"
                  >
                    {f.number(summary.changedAccountCount)}
                  </dd>
                </div>
              )}
              {summary.blockedCount > 0 && (
                <div className="flex items-baseline gap-1.5">
                  <dt className="text-xs text-warning">{tp('kpiBlocked')}</dt>
                  <dd
                    className="text-sm font-semibold text-warning tabular-nums"
                    data-testid="supplier-payable-kpi-blocked"
                  >
                    {f.number(summary.blockedCount)}
                  </dd>
                </div>
              )}
            </dl>
            {summary.byCurrency.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
                <span className="text-xs text-subtle-foreground">{tp('kpiTotalsByCurrency')}:</span>
                {summary.byCurrency.map((group) => (
                  <Badge
                    key={group.currency}
                    variant="secondary"
                    className="font-mono text-xs tabular-nums"
                    data-testid={`supplier-payable-currency-total-${group.currency}`}
                  >
                    {group.currency}: {f.money(group.totalAmount, group.currency)} ({group.count})
                  </Badge>
                ))}
              </div>
            )}
          </section>

          <div className="flex flex-wrap items-end gap-3" data-testid="supplier-payable-controls">
            <div className="min-w-52 flex-1 sm:max-w-xs">
              <Label htmlFor={searchInputId} className="text-xs text-subtle-foreground">
                {tp('searchLabel')}
              </Label>
              <Input
                ref={searchInputRef}
                id={searchInputId}
                type="search"
                placeholder={tp('searchPlaceholder')}
                className="mt-1 w-full min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                value={searchQuery}
                maxLength={100}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setExportedCount(null);
                }}
                data-testid="supplier-payable-search"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {readyVisibleIds.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={handleSelectAllReady}
                  data-testid="supplier-payable-select-ready"
                >
                  {tp('selectAllReady')}
                </Button>
              )}
              {activeSelectedIds.size > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={handleClearSelection}
                  data-testid="supplier-payable-clear-selection"
                >
                  {tp('clearSelection')}
                </Button>
              )}
              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={handleClearFilters}
                  data-testid="supplier-payable-clear-filters"
                >
                  {tp('clearFilters')}
                </Button>
              )}
            </div>
            <p
              className="ml-auto text-xs text-subtle-foreground tabular-nums"
              data-testid="supplier-payable-showing-count"
            >
              {tp('showingCount', {
                shown: String(filteredRows.length),
                total: String(rows.length),
              })}
            </p>
          </div>

          <div
            role="group"
            aria-label={tp('readinessGroupLabel')}
            className="flex flex-wrap items-center gap-1.5"
            data-testid="supplier-payable-readiness-chips"
          >
            {SUPPLIER_PAYABLE_READINESS_FILTERS.map((chip) => {
              const active = readinessFilter === chip;
              const count =
                chip === 'all' ? summary.totalCount : summary.countsByReadiness[chip];
              return (
                <Button
                  key={chip}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    setReadinessFilter(chip);
                    setExportedCount(null);
                  }}
                  data-testid={`supplier-payable-chip-${chip}`}
                >
                  {tp(`readiness.${chip}`)} ({count})
                </Button>
              );
            })}
          </div>

          {summary.currencies.length > 1 && (
            <div
              role="group"
              aria-label={tp('currencyGroupLabel')}
              className="flex flex-wrap items-center gap-1.5"
              data-testid="supplier-payable-currency-chips"
            >
              <Button
                type="button"
                size="sm"
                variant={effectiveCurrencyFilter === 'ALL' ? 'default' : 'outline'}
                aria-pressed={effectiveCurrencyFilter === 'ALL'}
                className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  setCurrencyFilter('ALL');
                  setExportedCount(null);
                }}
                data-testid="supplier-payable-currency-ALL"
              >
                {tp('currencyAll')} ({summary.totalCount})
              </Button>
              {summary.byCurrency.map((group) => {
                const active = effectiveCurrencyFilter === group.currency;
                return (
                  <Button
                    key={group.currency}
                    type="button"
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    aria-pressed={active}
                    className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      setCurrencyFilter(group.currency);
                      setExportedCount(null);
                    }}
                    data-testid={`supplier-payable-currency-${group.currency}`}
                  >
                    {group.currency} ({group.count})
                  </Button>
                );
              })}
            </div>
          )}

          <section
            aria-label={tp('discountBarLabel')}
            className="rounded-lg border border-border bg-card p-3"
            data-testid="supplier-payable-discount-bar"
          >
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p
                  className="text-xs font-semibold text-foreground"
                  data-testid="supplier-payable-selected-count"
                >
                  {cashOutPlan.selectedCount > 0
                    ? tp('selectedCount', { count: cashOutPlan.selectedCount })
                    : tp('selectPrompt')}
                </p>
                <p className="mt-0.5 text-xs text-subtle-foreground">
                  {tp('individualApprovalNote')}
                </p>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <div
                  role="group"
                  aria-label={tp('discountPresetsLabel')}
                  className="flex items-center gap-1"
                >
                  {EARLY_DISCOUNT_PRESETS.map((preset) => {
                    const active = cashOutPlan.discountValid && cashOutPlan.discountPercent === preset;
                    return (
                      <Button
                        key={preset}
                        type="button"
                        size="sm"
                        variant={active ? 'default' : 'outline'}
                        aria-pressed={active}
                        className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => {
                          setDiscountPctInput(preset);
                          setExportedCount(null);
                        }}
                        data-testid={`supplier-payable-discount-preset-${preset}`}
                      >
                        {preset === '0' ? tp('discountNone') : `${preset}%`}
                      </Button>
                    );
                  })}
                </div>
                <div className="w-28">
                  <Label htmlFor={discountInputId} className="text-xs text-subtle-foreground">
                    {tp('discountLabel')}
                  </Label>
                  <Input
                    id={discountInputId}
                    type="text"
                    inputMode="decimal"
                    placeholder={tp('discountCustomPlaceholder')}
                    className="mt-1 w-full min-h-11 md:min-h-9 pointer-coarse:min-h-11 tabular-nums focus-visible:ring-2 focus-visible:ring-ring"
                    value={discountPctInput}
                    maxLength={8}
                    aria-invalid={!cashOutPlan.discountValid}
                    aria-describedby={!cashOutPlan.discountValid ? discountErrorId : undefined}
                    onChange={(e) => {
                      setDiscountPctInput(e.target.value);
                      setExportedCount(null);
                    }}
                    data-testid="supplier-payable-discount-input"
                  />
                </div>
              </div>
            </div>
            {!cashOutPlan.discountValid && (
              <p
                id={discountErrorId}
                className="mt-2 text-xs text-destructive"
                role="alert"
                data-testid="supplier-payable-discount-error"
              >
                {tp('discountInvalid')}
              </p>
            )}
            {cashOutPlan.selectedCount > 0 && (
              <div className="mt-2.5 space-y-1.5 border-t border-border/60 pt-2.5">
                {cashOutPlan.byCurrency.map((group) => (
                  <div
                    key={group.currency}
                    className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs"
                    data-testid={`supplier-payable-plan-currency-${group.currency}`}
                  >
                    <span className="font-semibold text-foreground">{group.currency}</span>
                    <span className="text-muted-foreground tabular-nums">
                      {tp('grossTotal')}:{' '}
                      <strong className="text-foreground">
                        {f.money(group.grossTotal, group.currency)}
                      </strong>
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      {tp('discountSavings', { pct: cashOutPlan.discountPercent })}:{' '}
                      <strong className="text-foreground" data-testid={`supplier-payable-plan-savings-${group.currency}`}>
                        {f.money(group.discountSavings, group.currency)}
                      </strong>
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      {tp('netCashOut')}:{' '}
                      <strong className="text-foreground" data-testid={`supplier-payable-plan-net-${group.currency}`}>
                        {f.money(group.netCashOut, group.currency)}
                      </strong>
                    </span>
                  </div>
                ))}
                {cashOutPlan.changedAccountCount > 0 && (
                  <p
                    className="text-xs text-destructive"
                    data-testid="supplier-payable-plan-changed-notice"
                  >
                    {tp('selectedChangedNotice', { count: cashOutPlan.changedAccountCount })}
                  </p>
                )}
                {cashOutPlan.blockedCount > 0 && (
                  <p
                    className="text-xs text-warning"
                    data-testid="supplier-payable-plan-blocked-notice"
                  >
                    {tp('selectedBlockedNotice', { count: cashOutPlan.blockedCount })}
                  </p>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {requests.length > 0 && (
        <ul className="divide-y border-b border-border/60" key={`${scopeKey}:asked`}>
          {requests.map(({ item, proposalId }) => (
            <li key={item.purchaseDocumentId} className="py-3 text-sm" data-testid="supplier-payable-asked">
              <span className="font-medium text-foreground">{item.partyName}</span>{' '}
              <span className="text-muted-foreground">
                {t('invoice', { number: item.invoiceNumber, date: f.date(item.invoiceDate) })}
              </span>
              <p className="mt-1 text-foreground">
                {t('asked')}{' '}
                <Link to="/$slug/inbox/$id" params={{ slug, id: proposalId }} className="text-link underline">
                  {t('openProposal')}
                </Link>
              </p>
            </li>
          ))}
        </ul>
      )}
      {rows.length > 0 && filteredRows.length === 0 ? (
        <div
          className="mt-2 rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground"
          data-testid="supplier-payable-filtered-empty"
        >
          <p>{tp('filteredEmpty')}</p>
          {hasActiveFilters && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-2 min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={handleClearFilters}
            >
              {tp('clearFilters')}
            </Button>
          )}
        </div>
      ) : (
        <ul className="divide-y" key={scopeKey}>
          {filteredRows.map((item) => (
            <Row
              key={`${scopeKey}:${item.purchaseDocumentId}`}
              item={item}
              suggested={item.purchaseDocumentId === suggestedId}
              selected={activeSelectedIds.has(item.purchaseDocumentId)}
              onSelectChange={handleToggleSelect}
              onAsked={(id, proposalId) => {
                setAsked((prev) => ({ ...prev, [id]: { item, proposalId } }));
                setSelectedIds((prev) => {
                  if (!prev.has(id)) return prev;
                  const next = new Set(prev);
                  next.delete(id);
                  return next;
                });
              }}
            />
          ))}
        </ul>
      )}
      {list.data?.more && (
        <p className="mt-2 text-xs text-muted-foreground">{t('more', { count: String(items.length) })}</p>
      )}
    </section>
  );
}
