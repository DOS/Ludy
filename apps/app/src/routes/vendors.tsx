import { keepPreviousData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { isGlobalPack, type Party, type VendorCursor } from '@ludy/kernel-contract';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { PartyBalanceConfirmationDialog } from '../components/party-balance-confirmation-dialog.tsx';
import { SupplierBankPanel } from '../components/supplier-bank-panel.tsx';
import { SupplierPayablePanel } from '../components/supplier-payable-panel.tsx';
import { SupplierPaymentsPanel } from '../components/supplier-payments-panel.tsx';
import { EditParty, MergeParty, PartyDuplicates, refreshParties } from '../components/party-edit.tsx';
import { DataTable, Empty, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { accountLabel, pickableAccounts, type ChartAccount } from '../lib/accounts.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { nextVendorCursor } from '../lib/parties.ts';
import {
  VENDOR_HYGIENE_FILTERS,
  VENDOR_SORT_OPTIONS,
  buildVendorsCsv,
  canExportPartiesCsv,
  canonicalPartyControlAccount,
  downloadPartiesCsv,
  filterVendors,
  normalizePartySearchQuery,
  sortVendors,
  summarizeLoadedVendors,
  toBalanceConfirmationAccountDirection,
  todayExportIsoDate,
  vendorsCsvFilename,
  type VendorHygieneFilter,
  type VendorSortOption,
} from '../lib/parties-csv.ts';
import { toast } from '../lib/toast.ts';

// The debit account proposed first for a vendor's invoices (#319): set by approving an invoice, and here by owners and
// admins, to any account in use (a sub-account included). Everyone else sees it.
function DefaultAccount({
  vendor,
  accounts,
  canManage,
  legalEntityId,
}: {
  vendor: { id: string; name: string; defaultAccount: string | null };
  accounts: readonly ChartAccount[];
  canManage: boolean;
  legalEntityId?: string | undefined;
}) {
  const t = useTranslations('vendors');
  const set = useMutation(orpc.parties.setDefaultAccount.mutationOptions({ onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.parties.key() }) }));
  const current = accounts.find((a) => a.code === vendor.defaultAccount);
  if (!canManage) return <>{vendor.defaultAccount ? accountLabel(current ?? { code: vendor.defaultAccount, name: '' }) : t('noDefault')}</>;
  return (
    <>
      <NativeSelect
        size="sm"
        className="w-56 max-md:min-h-11 pointer-coarse:min-h-11"
        value={vendor.defaultAccount ?? ''}
        disabled={set.isPending}
        aria-label={t('defaultAccountOf', { name: vendor.name })}
        onChange={(e) => set.mutate({ partyId: vendor.id, accountCode: e.target.value || null, ...(legalEntityId ? { legalEntityId } : {}) })}
      >
        <NativeSelectOption value="">{t('noDefault')}</NativeSelectOption>
        {pickableAccounts(accounts, vendor.defaultAccount, 'purchase').map((a) => (
          <NativeSelectOption key={a.code} value={a.code}>
            {accountLabel(a)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </>
  );
}

// Pairs of vendors that look like one (same enterprise tax code, same phone, or names alike), strongest first, each
// with "Gộp" for owners and admins.
function DuplicateHints({ canManage, enabled }: { canManage: boolean; enabled: boolean }) {
  const t = useTranslations('vendors');
  const hints = useQuery({
    ...orpc.parties.duplicateHints.queryOptions({ input: {} }),
    enabled,
  });
  const mark = useMutation(orpc.parties.markDuplicate.mutationOptions({ onSuccess: refreshParties }));
  if (!enabled || !hints.data || hints.data.length === 0) return null;
  const label = (p: { name: string; taxCode: string | null }) => (p.taxCode ? `${p.name} (${p.taxCode})` : p.name);
  return (
    <section aria-label={t('hintsTitle')} className="accounting-panel-reveal mb-4 rounded-xl border bg-card p-4">
      <h2 className="text-sm font-medium text-foreground">{t('hintsTitle')}</h2>
      <p className="mb-2 text-xs text-subtle-foreground">{t('hintsIntro')}</p>
      <ul className="flex flex-col gap-2 text-sm">
        {hints.data.map((h) => (
          <li key={`${h.keep.id}-${h.duplicate.id}`} className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-foreground">
              {t('hint', { duplicate: label(h.duplicate), keep: label(h.keep) })}
              <span className="ml-2 text-xs text-subtle-foreground">{h.reasons.map((r) => t(`reasons.${r}`)).join(', ')}</span>
            </span>
            {canManage && (
              <ConfirmDialog
                disabled={mark.isPending}
                title={t('mergeConfirmTitle')}
                description={t('mergeConfirmDescription', { duplicate: label(h.duplicate), keep: label(h.keep) })}
                confirm={t('mergeConfirmAction')}
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    loading={mark.isPending && mark.variables?.partyId === h.duplicate.id}
                    disabled={mark.isPending}
                    data-testid="vendor-duplicate-merge"
                  />
                }
                onConfirm={() => mark.mutate({ partyId: h.duplicate.id, keepId: h.keep.id })}
              >
                {t('mergeHint', { keep: h.keep.name })}
              </ConfirmDialog>
            )}
          </li>
        ))}
      </ul>
      {mark.error && <ErrorText>{errorMessage(mark.error)}</ErrorText>}
    </section>
  );
}

function VendorRow({
  vendor,
  others,
  accounts,
  columns,
  canManage,
  canEdit,
  isOwner,
  legalEntityId,
  taxCodeLabel,
  defaultAccountLabel,
  isGlobalOrg,
}: {
  vendor: Party;
  others: readonly Party[];
  accounts: readonly ChartAccount[];
  columns: number;
  canManage: boolean;
  canEdit: boolean;
  isOwner: boolean;
  legalEntityId?: string | undefined;
  taxCodeLabel: string;
  defaultAccountLabel: string;
  isGlobalOrg: boolean;
}) {
  const t = useTranslations('vendors');
  const tc = useTranslations('balanceConfirmation');
  const f = useFormat();
  const [editing, setEditing] = useState(false);
  const tn = useTranslations('notes');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [notesOpen, setNotesOpen] = useState(false);
  const [bankOpen, setBankOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  useEffect(() => {
    if (!canEdit) {
      setEditing(false);
      setNotesOpen(false);
      setConfirmOpen(false);
    }
    if (!canManage) {
      setBankOpen(false);
    }
  }, [canEdit, canManage]);
  const controlAccountCode = canonicalPartyControlAccount('vendor', isGlobalOrg);
  return (
    <>
      <TableRow>
        <TableCell>
          <p className="font-medium text-foreground">{vendor.name}</p>
          {(vendor.email || vendor.phone) && <p className="text-xs text-subtle-foreground">{[vendor.phone, vendor.email].filter(Boolean).join(' · ')}</p>}
          <PartyDuplicates party={vendor} canManage={canManage} ns="vendors" />
        </TableCell>
        <TableCell data-label={taxCodeLabel} className="font-mono text-xs text-muted-foreground">{vendor.taxCode}</TableCell>
        <TableCell data-label={t('columns.address')} className="text-subtle-foreground">{vendor.address}</TableCell>
        <TableCell data-label={t('columns.documents')} className="text-muted-foreground tabular-nums">{f.number(vendor.documentCount)}</TableCell>
        <TableCell data-label={defaultAccountLabel} className="text-muted-foreground">
          <DefaultAccount vendor={vendor} accounts={accounts} canManage={canManage} legalEntityId={legalEntityId} />
        </TableCell>
        {canEdit && (
          <TableCell className="text-right">
            <div className="flex flex-wrap justify-end gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setConfirmOpen(true)}
                aria-label={tc('actionOf', { name: vendor.name })}
              >
                {tc('action')}
              </Button>
              {!editing && (
                <Button variant="ghost" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setEditing(true)} aria-label={t('editOf', { name: vendor.name })}>
                  {t('edit')}
                </Button>
              )}
              {/* A supplier's bank accounts (#3113): owners and admins only; the number is sealed and never shown. */}
              {canManage && (
                <Button variant="ghost" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setBankOpen((o) => !o)} aria-expanded={bankOpen} aria-label={`${t('bank.open')}: ${vendor.name}`} data-testid="vendor-bank-open">
                  {t('bank.open')}
                </Button>
              )}
              {/* The party's notes (#1671), beside its other actions. */}
              {notesInstalled() && (
                <Button variant="ghost" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setNotesOpen((o) => !o)} aria-expanded={notesOpen} aria-label={tn('panel.toggleOf', { name: vendor.name })}>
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
          partyId={vendor.id}
          partyName={vendor.name}
          legalEntityId={legalEntityId}
          defaultAccountCode={toBalanceConfirmationAccountDirection(controlAccountCode)}
          isGlobalPack={isGlobalOrg}
        />
      )}
      {canEdit && editing && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <div className="accounting-panel-reveal">
              <EditParty party={vendor} ns="vendors" onDone={() => setEditing(false)} />
              {canManage && (
                <div className="mt-4 border-t pt-3">
                  <MergeParty party={vendor} others={others} ns="vendors" />
                </div>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
      {bankOpen && canManage && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <div className="accounting-panel-reveal">
              <SupplierBankPanel partyId={vendor.id} canErase={isOwner} />
            </div>
          </TableCell>
        </TableRow>
      )}
      {canEdit && notesOpen && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <div className="accounting-panel-reveal">
              <RecordNotesPanel slug={slug} target={{ targetType: 'kernel.party', targetId: vendor.id }} headingId={`notes-${vendor.id}`} label={tn('panel.toggleOf', { name: vendor.name })} />
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function VendorsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const scopeKey = `${slug ?? ''}:${entity.legalEntityId ?? ''}`;
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      void queryClient.resetQueries?.({ queryKey: orpc.parties.vendors.key() });
      void queryClient.resetQueries?.({ queryKey: orpc.parties.duplicateHints.key() });
      void queryClient.resetQueries?.({ queryKey: orpc.accounts.list.key() });
    }
  }, [scopeKey]);
  return (
    <VendorsPageBody
      key={scopeKey}
      slug={slug}
      legalEntityId={entity.legalEntityId}
      entityReady={entity.ready}
    />
  );
}

function VendorsPageBody({
  slug,
  legalEntityId,
  entityReady,
}: {
  slug: string;
  legalEntityId: string | undefined;
  entityReady: boolean;
}) {
  const t = useTranslations('vendors');
  const f = useFormat();
  const sortSelectId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // ?q= from a link (a party found by the command palette, #673) starts the filter.
  const search: { q?: string } = useSearch({ strict: false });
  const [q, setQ] = useState(search.q ?? '');
  const [hygieneFilter, setHygieneFilter] = useState<VendorHygieneFilter>('all');
  const [sortBy, setSortBy] = useState<VendorSortOption>('name_asc');
  useEffect(() => {
    setQ(search.q ?? '');
  }, [search.q]);
  useEffect(() => {
    setHygieneFilter('all');
    setSortBy('name_asc');
  }, [slug, legalEntityId]);
  const liveQuery = normalizePartySearchQuery(q);
  const term = useDeferredValue(liveQuery);
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed tenant isolation: prior org roles, pack, and queries never leak across slug switches (#12831).
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const canManage = orgMatchesSlug && (org.data?.role === 'owner' || org.data?.role === 'admin');
  const canEdit = canManage || (orgMatchesSlug && org.data?.role === 'member');
  const isOwner = orgMatchesSlug && org.data?.role === 'owner';
  const vendors = useInfiniteQuery({
    ...orpc.parties.vendors.infiniteOptions({
      input: (after: VendorCursor | undefined) => ({ ...(term ? { q: term } : {}), ...(after ? { after } : {}) }),
      initialPageParam: undefined as VendorCursor | undefined,
      getNextPageParam: nextVendorCursor,
      placeholderData: keepPreviousData,
    }),
    enabled: entityReady && orgMatchesSlug,
  });
  const rows = useMemo(
    () => (orgMatchesSlug ? (vendors.data?.pages.flatMap((p) => p.items) ?? []) : []),
    [orgMatchesSlug, vendors.data],
  );
  const summary = useMemo(() => summarizeLoadedVendors(rows, hygieneFilter), [rows, hygieneFilter]);
  const filteredRows = useMemo(() => filterVendors(rows, hygieneFilter), [rows, hygieneFilter]);
  const sortedRows = useMemo(() => sortVendors(filteredRows, sortBy), [filteredRows, sortBy]);
  // Retain loaded vendor names across search filtering and pagination so SupplierPaymentsPanel never drops known names (#10782).
  // VendorsPage keys VendorsPageBody by [slug, legalEntityId], so this lookup resets cleanly on tenant or legal entity switch.
  const [knownVendorNames, setKnownVendorNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    if (rows.length === 0) return;
    setKnownVendorNames((prev) => {
      let changed = false;
      for (const v of rows) {
        if (prev.get(v.id) !== v.name) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Map(prev);
      for (const v of rows) next.set(v.id, v.name);
      return next;
    });
  }, [rows]);
  const supplierNames = useMemo(() => {
    if (rows.length === 0) return knownVendorNames;
    const merged = new Map(knownVendorNames);
    for (const v of rows) merged.set(v.id, v.name);
    return merged;
  }, [knownVendorNames, rows]);
  const accounts = useQuery({
    ...(legalEntityId
      ? orpc.accounts.list.queryOptions({ input: { legalEntityId } })
      : orpc.accounts.list.queryOptions()),
    enabled: entityReady && orgMatchesSlug,
  });
  const accountRows = useMemo(
    () => (orgMatchesSlug ? (accounts.data ?? []) : []),
    [orgMatchesSlug, accounts.data],
  );

  const searchLabel = isGlobalOrg ? t('global.search') : t('search');
  const taxCodeLabel = isGlobalOrg ? t('global.taxCode') : t('columns.taxCode');
  const defaultAccountLabel = isGlobalOrg ? t('global.defaultAccount') : t('columns.defaultAccount');
  const head = [t('columns.name'), taxCodeLabel, t('columns.address'), t('columns.documents'), defaultAccountLabel, ...(canEdit ? [''] : [])];
  const orgFailed = !orgMatchesSlug && Boolean(org.error);
  const showSkeleton = !orgFailed && (vendors.isPending || (!orgMatchesSlug && !vendors.error));
  const exportReady = canExportPartiesCsv({
    orgMatchesSlug,
    isPending: showSkeleton,
    isPlaceholderData: Boolean(vendors.isPlaceholderData),
    liveQuery,
    deferredQuery: term,
    rowCount: sortedRows.length,
  });

  const accountByCode = useMemo(() => {
    const map = new Map<string, ChartAccount>();
    for (const acc of accountRows) {
      map.set(acc.code, acc);
    }
    return map;
  }, [accountRows]);

  const filterCounts: Record<VendorHygieneFilter, number> = {
    all: summary.totalCount,
    missing_tax_code: summary.missingTaxCodeCount,
    missing_default_account: summary.missingDefaultAccountCount,
  };

  const filterLabelOf = (choice: VendorHygieneFilter): string => {
    if (choice === 'all') return t('filters.all');
    if (choice === 'missing_tax_code') {
      return isGlobalOrg ? t('global.filterMissingTaxCode') : t('filters.missingTaxCode');
    }
    return isGlobalOrg ? t('filters.missingDefaultAccountGlobal') : t('filters.missingDefaultAccount');
  };

  const summaryText =
    hygieneFilter === 'missing_tax_code'
      ? isGlobalOrg
        ? t('filters.summaryMissingTaxCodeGlobal', { count: summary.filteredCount, total: summary.totalCount })
        : t('filters.summaryMissingTaxCode', { count: summary.filteredCount, total: summary.totalCount })
      : hygieneFilter === 'missing_default_account'
        ? isGlobalOrg
          ? t('filters.summaryMissingDefaultAccountGlobal', { count: summary.filteredCount, total: summary.totalCount })
          : t('filters.summaryMissingDefaultAccount', { count: summary.filteredCount, total: summary.totalCount })
        : isGlobalOrg
          ? t('filters.summaryAllGlobal', {
              count: summary.totalCount,
              missingTaxCount: summary.missingTaxCodeCount,
              missingAccountCount: summary.missingDefaultAccountCount,
            })
          : t('filters.summaryAll', {
              count: summary.totalCount,
              missingTaxCount: summary.missingTaxCodeCount,
              missingAccountCount: summary.missingDefaultAccountCount,
            });

  const sortLabelOf = (choice: VendorSortOption): string => {
    if (choice === 'documents_desc') return t('sort.documentsDesc');
    if (choice === 'missing_tax_code_first') {
      return isGlobalOrg ? t('sort.missingTaxIdFirst') : t('sort.missingTaxCodeFirst');
    }
    return t('sort.nameAsc');
  };

  const handleExportCsv = () => {
    const syncLiveQuery = normalizePartySearchQuery(searchInputRef.current?.value ?? q);
    if (
      !canExportPartiesCsv({
        orgMatchesSlug,
        isPending: showSkeleton,
        isPlaceholderData: Boolean(vendors.isPlaceholderData),
        liveQuery: syncLiveQuery,
        deferredQuery: term,
        rowCount: sortedRows.length,
      })
    ) {
      return;
    }
    try {
      const hasMore = Boolean(vendors.hasNextPage);
      const csv = buildVendorsCsv({
        rows: sortedRows,
        hasNextPage: hasMore,
        labels: {
          headers: {
            name: t('csv.headers.name'),
            taxCode: isGlobalOrg ? t('csv.headers.taxId') : t('csv.headers.taxCode'),
            address: t('csv.headers.address'),
            phone: t('csv.headers.phone'),
            email: t('csv.headers.email'),
            documents: t('csv.headers.documents'),
            defaultAccount: isGlobalOrg ? t('csv.headers.defaultAccountGlobal') : t('csv.headers.defaultAccount'),
            notes: t('csv.headers.notes'),
          },
          truncatedRowLabel: t('csv.truncatedRowLabel'),
          truncatedNotice: t('csv.truncatedNotice'),
        },
        resolveDefaultAccount: (code) => {
          if (!code) return '';
          const found = accountByCode.get(code);
          return found ? accountLabel(found) : code;
        },
      });
      if (downloadPartiesCsv(vendorsCsvFilename(hygieneFilter, todayExportIsoDate(), slug), csv)) {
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

  return (
    <PageCanvas>
      <PageHeader title={t('title')} subtitle={isGlobalOrg ? t('global.subtitle') : t('subtitle')} />
      {canEdit && <DuplicateHints canManage={canManage} enabled={orgMatchesSlug} />}
      {canManage && <SupplierPayablePanel slug={slug} />}
      {canManage && <SupplierPaymentsPanel names={supplierNames} legalEntityId={legalEntityId} />}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
          <div className="w-full max-w-sm">
            <Input type="search" placeholder={searchLabel} aria-label={searchLabel} value={q} ref={searchInputRef} maxLength={100} className="max-md:min-h-11 pointer-coarse:min-h-11" onChange={(e) => setQ(e.target.value)} />
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={t('filters.groupLabel')}
            data-testid="vendors-filter-pills"
          >
            {VENDOR_HYGIENE_FILTERS.map((choice) => {
              const active = hygieneFilter === choice;
              return (
                <Button
                  key={choice}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className="gap-1.5 max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setHygieneFilter(choice)}
                  data-testid={`vendors-filter-${choice}`}
                >
                  <span>{filterLabelOf(choice)}</span>
                  <span
                    className={cn(
                      'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums',
                      active ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground',
                    )}
                    data-testid={`vendors-filter-count-${choice}`}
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
              onChange={(e) => setSortBy(e.target.value as VendorSortOption)}
              data-testid="vendors-sort-select"
            >
              {VENDOR_SORT_OPTIONS.map((choice) => (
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
            data-testid="vendors-export-csv"
          >
            {t('csv.exportButton')}
          </Button>
        </div>
      </div>
      <p className="sr-only" role="status" aria-live="polite" data-testid="vendors-live-status">
        {!showSkeleton && !orgFailed && !vendors.error && rows.length === 0
          ? isGlobalOrg
            ? t('filters.summaryAllGlobal', { count: 0, missingTaxCount: 0, missingAccountCount: 0 })
            : t('filters.summaryAll', { count: 0, missingTaxCount: 0, missingAccountCount: 0 })
          : ''}
      </p>
      {rows.length > 0 && (
        <div
          className="accounting-panel-reveal mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
          data-testid="vendors-loaded-summary"
        >
          <p role="status" aria-live="polite" data-testid="vendors-filter-summary">
            {summaryText}
            {vendors.hasNextPage ? ` ${t('filters.summaryMoreSuffix')}` : ''}
          </p>
        </div>
      )}
      {showSkeleton ? (
        <div aria-busy="true" className="accounting-shimmer" data-testid="vendors-skeleton">
          <TableSkeleton columns={head.length} />
        </div>
      ) : orgFailed ? (
        <div className="accounting-panel-reveal">
          <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
        </div>
      ) : vendors.error && rows.length === 0 ? (
        <div className="accounting-panel-reveal">
          <LoadError error={vendors.error} refetch={vendors.refetch} isFetching={vendors.isFetching} />
        </div>
      ) : rows.length === 0 ? (
        <div className="accounting-entry-reveal">
          {term ? (
            <Empty title={t('noMatch')} />
          ) : (
            <Empty
              title={t('empty')}
              hint={isGlobalOrg ? t('global.emptyHint') : t('emptyHint')}
              action={
                <Link
                  to="/$slug/inbox"
                  params={{ slug }}
                  className={buttonVariants({
                    variant: 'outline',
                    className: 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                  })}
                >
                  {t('openInbox')}
                </Link>
              }
            />
          )}
        </div>
      ) : (
        <div className="accounting-entry-reveal">
          {sortedRows.length === 0 ? (
            <div className="accounting-panel-reveal">
              <Empty
                compact
                title={t('filters.noMatch')}
                hint={vendors.hasNextPage ? t('filters.noMatchMoreHint') : undefined}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setHygieneFilter('all')}
                    data-testid="vendors-filter-reset"
                  >
                    {t('filters.reset')}
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
              <DataTable head={head} stacked>
                {sortedRows.map((v) => (
                  <VendorRow
                    key={v.id}
                    vendor={v}
                    others={rows}
                    accounts={accountRows}
                    columns={head.length}
                    canManage={canManage}
                    canEdit={canEdit}
                    isOwner={isOwner}
                    legalEntityId={legalEntityId}
                    taxCodeLabel={taxCodeLabel}
                    defaultAccountLabel={defaultAccountLabel}
                    isGlobalOrg={isGlobalOrg}
                  />
                ))}
              </DataTable>
            </div>
          )}
          {vendors.error && (
            <div className="accounting-panel-reveal mt-3">
              <LoadError error={vendors.error} refetch={vendors.refetch} isFetching={vendors.isFetching} />
            </div>
          )}
          {vendors.hasNextPage && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="vendors-more-status">
                {t('more', { count: rows.length })}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                loading={vendors.isFetchingNextPage}
                disabled={vendors.isFetchingNextPage}
                onClick={() => void vendors.fetchNextPage()}
                data-testid="vendors-load-more"
              >
                {t('loadMore')}
              </Button>
            </div>
          )}
        </div>
      )}
    </PageCanvas>
  );
}
