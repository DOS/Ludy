// Customers (issue #670): the parties of the org's sales invoices (#313) and of its receivables, with each one's tax
// code, what it owes on 131 today and its latest invoice. The same edit actions as vendors (#887): owners, admins and
// members correct a customer's name and contact details; owners and admins merge duplicates and separate them. ?q=
// opens the screen on a search (a sale proposal and the receivables report link here with the customer's tax code).
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, type Customer, type CustomerCursor } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { PartnerVirtualAccountCard, isPaymentCollectionConfigured } from '../components/finance/virtual-account-panel.tsx';
import { PartyBalanceConfirmationDialog } from '../components/party-balance-confirmation-dialog.tsx';
import { EditParty, MergeParty, PartyDuplicates } from '../components/party-edit.tsx';
import { DataTable, Empty, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { nextCustomerCursor } from '../lib/parties.ts';
import {
  CUSTOMER_BALANCE_FILTERS,
  CUSTOMER_SORT_OPTIONS,
  buildCustomersCsv,
  canExportPartiesCsv,
  canonicalPartyControlAccount,
  customersCsvFilename,
  downloadPartiesCsv,
  filterCustomers,
  normalizePartySearchQuery,
  sortCustomers,
  summarizeLoadedCustomers,
  toBalanceConfirmationAccountDirection,
  todayExportIsoDate,
  type CustomerBalanceFilter,
  type CustomerSortOption,
} from '../lib/parties-csv.ts';
import { toast } from '../lib/toast.ts';

const NUM = 'text-right tabular-nums';

function CustomerRow({
  customer,
  others,
  columns,
  canManage,
  canEdit,
  legalEntityId,
  taxCodeLabel,
  bookCurrency,
  isGlobalOrg,
}: {
  customer: Customer;
  others: readonly Customer[];
  columns: number;
  canManage: boolean;
  canEdit: boolean;
  legalEntityId?: string | undefined;
  taxCodeLabel: string;
  bookCurrency: string;
  isGlobalOrg: boolean;
}) {
  const t = useTranslations('customers');
  const tc = useTranslations('balanceConfirmation');
  const tn = useTranslations('notes');
  const tva = useTranslations('tingeeCollection.partnerVa');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [editing, setEditing] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [vaOpen, setVaOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  useEffect(() => {
    if (!canEdit) {
      setEditing(false);
      setNotesOpen(false);
      setVaOpen(false);
      setConfirmOpen(false);
    }
  }, [canEdit]);
  const controlAccountCode = canonicalPartyControlAccount('customer', isGlobalOrg);
  const collectionAvailable = isPaymentCollectionConfigured();
  const contact = [customer.phone, customer.email].filter(Boolean).join(' · ');
  return (
    <>
      <TableRow>
        <TableCell className="min-w-48">
          <p className="font-medium text-foreground">{customer.name}</p>
          {customer.address && <p className="text-xs text-subtle-foreground">{customer.address}</p>}
          {contact && <p className="text-xs text-subtle-foreground">{contact}</p>}
          <PartyDuplicates party={customer} canManage={canManage} ns="customers" />
        </TableCell>
        <TableCell data-label={taxCodeLabel} className="font-mono text-xs text-muted-foreground">{customer.taxCode ?? ''}</TableCell>
        <TableCell data-label={t('columns.invoices')} className={`${NUM} text-muted-foreground`}>{f.number(customer.invoiceCount)}</TableCell>
        <TableCell data-label={t('columns.lastInvoice')} className="text-muted-foreground tabular-nums">{customer.lastInvoiceDate ? f.date(customer.lastInvoiceDate) : t('noInvoice')}</TableCell>
        <TableCell data-label={t('columns.receivable')} className={`${NUM} font-medium text-foreground`}>{f.money(customer.receivable, bookCurrency)}</TableCell>
        {canEdit && (
          <TableCell className="text-right">
            <div className="flex flex-wrap justify-end gap-1">
              {collectionAvailable && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setVaOpen((o) => !o)}
                  aria-expanded={vaOpen}
                  aria-label={`${tva('toggleButton')}: ${customer.name}`}
                  data-testid={`customer-va-toggle-${customer.id}`}
                >
                  {tva('toggleButton')}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setConfirmOpen(true)}
                aria-label={tc('actionOf', { name: customer.name })}
              >
                {tc('action')}
              </Button>
              {!editing && (
                <Button variant="ghost" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setEditing(true)} aria-label={t('editOf', { name: customer.name })}>
                  {t('edit')}
                </Button>
              )}
              {/* The party's notes (#1671), beside its other actions. */}
              {notesInstalled() && (
                <Button variant="ghost" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setNotesOpen((o) => !o)} aria-expanded={notesOpen} aria-label={tn('panel.toggleOf', { name: customer.name })}>
                  {tn('panel.title')}
                </Button>
              )}
            </div>
          </TableCell>
        )}
      </TableRow>
      {canEdit && confirmOpen && (
        <PartyBalanceConfirmationDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          partyId={customer.id}
          partyName={customer.name}
          legalEntityId={legalEntityId}
          defaultAccountCode={toBalanceConfirmationAccountDirection(controlAccountCode)}
          isGlobalPack={isGlobalOrg}
        />
      )}
      {canEdit && editing && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <div className="accounting-panel-reveal">
              <EditParty party={customer} ns="customers" onDone={() => setEditing(false)} />
              {canManage && (
                <div className="mt-4 border-t pt-3">
                  <MergeParty party={customer} others={others} ns="customers" />
                </div>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
      {canEdit && collectionAvailable && vaOpen && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <div className="accounting-panel-reveal">
              <PartnerVirtualAccountCard partyId={customer.id} partyName={customer.name} canEdit={canEdit} />
            </div>
          </TableCell>
        </TableRow>
      )}
      {canEdit && notesOpen && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <div className="accounting-panel-reveal">
              <RecordNotesPanel slug={slug} target={{ targetType: 'kernel.party', targetId: customer.id }} headingId={`notes-${customer.id}`} label={tn('panel.toggleOf', { name: customer.name })} />
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function CustomersPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  // The customers of the entity chosen in the shell, with its own receivable (#1534).
  const entity = useChosenEntity();
  const scopeKey = `${slug ?? ''}:${entity.legalEntityId ?? ''}`;
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      void queryClient.resetQueries?.({ queryKey: orpc.parties.customers.key() });
    }
  }, [scopeKey]);
  return (
    <CustomersPageBody
      key={scopeKey}
      slug={slug}
      legalEntityId={entity.legalEntityId}
      entityReady={entity.ready}
    />
  );
}

function CustomersPageBody({
  slug,
  legalEntityId,
  entityReady,
}: {
  slug: string;
  legalEntityId: string | undefined;
  entityReady: boolean;
}) {
  const t = useTranslations('customers');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const sortSelectId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const search: { q?: string } = useSearch({ strict: false });
  const [q, setQ] = useState(search.q ?? '');
  const [balanceFilter, setBalanceFilter] = useState<CustomerBalanceFilter>('all');
  const [sortBy, setSortBy] = useState<CustomerSortOption>('name_asc');
  // A link followed while the screen is open (from the receivables report, the command palette) sets the search again.
  useEffect(() => {
    setQ(search.q ?? '');
  }, [search.q]);
  useEffect(() => {
    setBalanceFilter('all');
    setSortBy('name_asc');
  }, [slug, legalEntityId]);
  const liveQuery = normalizePartySearchQuery(q);
  const term = useDeferredValue(liveQuery);
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed tenant isolation: prior org roles, pack, currency, and queries never leak across slug switches (#12831).
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const canManage = orgMatchesSlug && (org.data?.role === 'owner' || org.data?.role === 'admin');
  const canEdit = canManage || (orgMatchesSlug && org.data?.role === 'member');
  const bookCurrency = orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency;
  // A page at a time (the server sends at most CUSTOMER_PAGE_SIZE); Load more asks for the customers after the last.
  const customers = useInfiniteQuery({
    ...orpc.parties.customers.infiniteOptions({
      input: (after: CustomerCursor | undefined) => ({
        ...(term ? { q: term } : {}),
        ...(after ? { after } : {}),
        legalEntityId,
      }),
      initialPageParam: undefined as CustomerCursor | undefined,
      getNextPageParam: nextCustomerCursor,
      placeholderData: keepPreviousData,
    }),
    enabled: entityReady && orgMatchesSlug,
  });
  const rows = useMemo(
    () => (orgMatchesSlug ? (customers.data?.pages.flatMap((p) => p.items) ?? []) : []),
    [orgMatchesSlug, customers.data],
  );
  const summary = useMemo(() => summarizeLoadedCustomers(rows, balanceFilter), [rows, balanceFilter]);
  const filteredRows = useMemo(() => filterCustomers(rows, balanceFilter), [rows, balanceFilter]);
  const sortedRows = useMemo(() => sortCustomers(filteredRows, sortBy), [filteredRows, sortBy]);
  const taxCodeLabel = isGlobalOrg ? t('global.taxCode') : t('columns.taxCode');
  const searchLabel = isGlobalOrg ? t('global.search') : t('search');
  const head = [t('columns.name'), taxCodeLabel, t('columns.invoices'), t('columns.lastInvoice'), t('columns.receivable'), ...(canEdit ? [''] : [])];
  const orgFailed = !orgMatchesSlug && Boolean(org.error);
  const showSkeleton = !orgFailed && (customers.isPending || (!orgMatchesSlug && !customers.error));
  const exportReady = canExportPartiesCsv({
    orgMatchesSlug,
    isPending: showSkeleton,
    isPlaceholderData: Boolean(customers.isPlaceholderData),
    liveQuery,
    deferredQuery: term,
    rowCount: sortedRows.length,
  });

  const filterCounts: Record<CustomerBalanceFilter, number> = {
    all: summary.totalCount,
    open_receivable: summary.openReceivableCount,
  };

  const sortLabelOf = (choice: CustomerSortOption): string => {
    if (choice === 'receivable_desc') return t('sort.receivableDesc');
    if (choice === 'last_invoice_desc') return t('sort.lastInvoiceDesc');
    return t('sort.nameAsc');
  };

  const handleExportCsv = () => {
    const syncLiveQuery = normalizePartySearchQuery(searchInputRef.current?.value ?? q);
    if (
      !canExportPartiesCsv({
        orgMatchesSlug,
        isPending: showSkeleton,
        isPlaceholderData: Boolean(customers.isPlaceholderData),
        liveQuery: syncLiveQuery,
        deferredQuery: term,
        rowCount: sortedRows.length,
      })
    ) {
      return;
    }
    try {
      const hasMore = Boolean(customers.hasNextPage);
      const csv = buildCustomersCsv({
        rows: sortedRows,
        currency: bookCurrency,
        hasNextPage: hasMore,
        labels: {
          headers: {
            name: t('csv.headers.name'),
            taxCode: isGlobalOrg ? t('csv.headers.taxId') : t('csv.headers.taxCode'),
            address: t('csv.headers.address'),
            phone: t('csv.headers.phone'),
            email: t('csv.headers.email'),
            invoices: t('csv.headers.invoices'),
            lastInvoice: t('csv.headers.lastInvoice'),
            receivable: t('csv.headers.receivable'),
            currency: t('csv.headers.currency'),
            notes: t('csv.headers.notes'),
          },
          truncatedRowLabel: t('csv.truncatedRowLabel'),
          truncatedNotice: t('csv.truncatedNotice'),
        },
      });
      if (downloadPartiesCsv(customersCsvFilename(balanceFilter, todayExportIsoDate(), slug), csv)) {
        toast(
          hasMore
            ? t('csv.exportedTruncated', { count: sortedRows.length })
            : t('csv.exported', { count: sortedRows.length }),
          'success',
        );
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const summaryText =
    balanceFilter === 'open_receivable'
      ? t('filters.summaryOpen', { count: summary.filteredCount, total: summary.totalCount })
      : t('filters.summaryAll', { count: summary.totalCount, openCount: summary.openReceivableCount });

  return (
    <PageCanvas>
      <PageHeader title={t('title')} subtitle={isGlobalOrg ? t('global.subtitle') : t('subtitle')} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
          <div className="w-full max-w-sm">
            <Input
              ref={searchInputRef}
              type="search"
              placeholder={searchLabel}
              aria-label={searchLabel}
              maxLength={100}
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={t('filters.groupLabel')}
            data-testid="customers-filter-pills"
          >
            {CUSTOMER_BALANCE_FILTERS.map((choice) => {
              const active = balanceFilter === choice;
              return (
                <Button
                  key={choice}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className="gap-1.5 max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setBalanceFilter(choice)}
                  data-testid={`customers-filter-${choice}`}
                >
                  <span>{choice === 'all' ? t('filters.all') : t('filters.openReceivable')}</span>
                  <span
                    className={cn(
                      'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums',
                      active ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground',
                    )}
                    data-testid={`customers-filter-count-${choice}`}
                  >
                    {f.number(filterCounts[choice])}
                  </span>
                </Button>
              );
            })}
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          <div className="min-w-0 flex-1 sm:w-56 sm:flex-none">
            <label htmlFor={sortSelectId} className="sr-only">
              {t('sort.label')}
            </label>
            <NativeSelect
              id={sortSelectId}
              className="w-full min-w-0 max-md:min-h-11 pointer-coarse:min-h-11"
              value={sortBy}
              aria-label={t('sort.label')}
              onChange={(e) => setSortBy(e.target.value as CustomerSortOption)}
              data-testid="customers-sort-select"
            >
              {CUSTOMER_SORT_OPTIONS.map((choice) => (
                <NativeSelectOption key={choice} value={choice}>
                  {sortLabelOf(choice)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            disabled={!exportReady}
            aria-label={t('csv.exportAria')}
            onClick={handleExportCsv}
            data-testid="customers-export-csv"
          >
            {t('csv.exportButton')}
          </Button>
        </div>
      </div>
      <p className="sr-only" role="status" aria-live="polite" data-testid="customers-live-status">
        {!showSkeleton && !orgFailed && !customers.error && rows.length === 0
          ? t('filters.summaryAll', { count: 0, openCount: 0 })
          : ''}
      </p>
      {rows.length > 0 && (
        <div
          className="accounting-panel-reveal mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
          data-testid="customers-loaded-summary"
        >
          <p role="status" aria-live="polite" data-testid="customers-filter-summary">
            {summaryText}
            {customers.hasNextPage ? ` ${t('filters.summaryMoreSuffix')}` : ''}
          </p>
          <p className="font-medium text-foreground tabular-nums" data-testid="customers-loaded-total">
            {balanceFilter === 'open_receivable' ? t('filters.openTotalLabel') : t('filters.loadedTotalLabel')}:{' '}
            <span>{f.money(summary.filteredReceivableTotal, bookCurrency)}</span>
          </p>
        </div>
      )}
      {showSkeleton ? (
        <div aria-busy="true" className="accounting-shimmer" data-testid="customers-skeleton">
          <TableSkeleton columns={head.length} />
        </div>
      ) : orgFailed ? (
        <div className="accounting-panel-reveal">
          <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
        </div>
      ) : customers.error && rows.length === 0 ? (
        <div className="accounting-panel-reveal">
          <LoadError error={customers.error} refetch={customers.refetch} isFetching={customers.isFetching} />
        </div>
      ) : rows.length === 0 ? (
        <div className="accounting-entry-reveal">
          <Empty title={term ? t('noMatch') : t('empty')} hint={term ? undefined : t('emptyHint')} />
        </div>
      ) : (
        <div className="accounting-entry-reveal">
          {sortedRows.length === 0 ? (
            <div className="accounting-panel-reveal">
              <Empty
                compact
                title={t('filters.noMatch')}
                hint={customers.hasNextPage ? t('filters.noMatchMoreHint') : undefined}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setBalanceFilter('all')}
                    data-testid="customers-filter-reset"
                  >
                    {t('filters.reset')}
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
              <DataTable head={head} numeric={[2, 4]} stacked>
                {sortedRows.map((c) => (
                  <CustomerRow
                    key={c.id}
                    customer={c}
                    others={rows}
                    columns={head.length}
                    canManage={canManage}
                    canEdit={canEdit}
                    legalEntityId={legalEntityId}
                    taxCodeLabel={taxCodeLabel}
                    bookCurrency={bookCurrency}
                    isGlobalOrg={isGlobalOrg}
                  />
                ))}
              </DataTable>
            </div>
          )}
          {customers.error && (
            <div className="accounting-panel-reveal mt-3">
              <LoadError error={customers.error} refetch={customers.refetch} isFetching={customers.isFetching} />
            </div>
          )}
          {customers.hasNextPage && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="customers-more-status">
                {t('more', { count: rows.length })}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                loading={customers.isFetchingNextPage}
                disabled={customers.isFetchingNextPage}
                onClick={() => void customers.fetchNextPage()}
                data-testid="customers-load-more"
              >
                {t('loadMore')}
              </Button>
            </div>
          )}
          <p className="mt-3 text-xs text-subtle-foreground">
            {isGlobalOrg ? t('global.receivableNote') : t('receivableNote')}{' '}
            {/* Underlined: in a sentence a link is told apart by more than its color (WCAG 1.4.1, #1572). */}
            <Link
              to="/$slug/ledger"
              params={{ slug }}
              className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
            >
              {t('toLedger')}
            </Link>
          </p>
        </div>
      )}
    </PageCanvas>
  );
}
