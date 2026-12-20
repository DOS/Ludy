import { keepPreviousData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { Party, VendorCursor } from '@ludy/kernel-contract';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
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

// The debit account proposed first for a vendor's invoices (#319): set by approving an invoice, and here by owners and
// admins, to any account in use (a sub-account included). Everyone else sees it.
function DefaultAccount({ vendor, accounts, canManage }: { vendor: { id: string; name: string; defaultAccount: string | null }; accounts: readonly ChartAccount[]; canManage: boolean }) {
  const t = useTranslations('vendors');
  const set = useMutation(orpc.parties.setDefaultAccount.mutationOptions({ onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.parties.key() }) }));
  const current = accounts.find((a) => a.code === vendor.defaultAccount);
  if (!canManage) return <>{vendor.defaultAccount ? accountLabel(current ?? { code: vendor.defaultAccount, name: '' }) : t('noDefault')}</>;
  return (
    <>
      <NativeSelect
        size="sm"
        className="w-56"
        value={vendor.defaultAccount ?? ''}
        disabled={set.isPending}
        aria-label={t('defaultAccountOf', { name: vendor.name })}
        onChange={(e) => set.mutate({ partyId: vendor.id, accountCode: e.target.value || null })}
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
function DuplicateHints({ canManage }: { canManage: boolean }) {
  const t = useTranslations('vendors');
  const hints = useQuery(orpc.parties.duplicateHints.queryOptions({ input: {} }));
  const mark = useMutation(orpc.parties.markDuplicate.mutationOptions({ onSuccess: refreshParties }));
  if (!hints.data || hints.data.length === 0) return null;
  const label = (p: { name: string; taxCode: string | null }) => (p.taxCode ? `${p.name} (${p.taxCode})` : p.name);
  return (
    <section aria-label={t('hintsTitle')} className="mb-4 rounded-xl border bg-card p-4">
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
                    className="min-h-11"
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
  canManage,
  canEdit,
  isOwner,
}: {
  vendor: Party;
  others: readonly Party[];
  accounts: readonly ChartAccount[];
  canManage: boolean;
  canEdit: boolean;
  isOwner: boolean;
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
  return (
    <>
      <TableRow>
        <TableCell>
          <p className="font-medium text-foreground">{vendor.name}</p>
          {(vendor.email || vendor.phone) && <p className="text-xs text-subtle-foreground">{[vendor.phone, vendor.email].filter(Boolean).join(' · ')}</p>}
          <PartyDuplicates party={vendor} canManage={canManage} ns="vendors" />
        </TableCell>
        <TableCell data-label={t('columns.taxCode')} className="font-mono text-xs text-muted-foreground">{vendor.taxCode}</TableCell>
        <TableCell data-label={t('columns.address')} className="text-subtle-foreground">{vendor.address}</TableCell>
        <TableCell data-label={t('columns.documents')} className="text-muted-foreground tabular-nums">{f.number(vendor.documentCount)}</TableCell>
        <TableCell data-label={t('columns.defaultAccount')} className="text-muted-foreground">
          <DefaultAccount vendor={vendor} accounts={accounts} canManage={canManage} />
        </TableCell>
        {canEdit && (
          <TableCell className="text-right">
            <div className="flex flex-wrap justify-end gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11"
                onClick={() => setConfirmOpen(true)}
                aria-label={tc('actionOf', { name: vendor.name })}
              >
                {tc('action')}
              </Button>
              {!editing && (
                <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setEditing(true)} aria-label={t('editOf', { name: vendor.name })}>
                  {t('edit')}
                </Button>
              )}
              {/* A supplier's bank accounts (#3113): owners and admins only; the number is sealed and never shown. */}
              {canManage && (
                <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setBankOpen((o) => !o)} aria-expanded={bankOpen} aria-label={t('bank.openOf', { name: vendor.name })} data-testid="vendor-bank-open">
                  {t('bank.open')}
                </Button>
              )}
              {/* The party's notes (#1671), beside its other actions. */}
              {notesInstalled() && (
                <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setNotesOpen((o) => !o)} aria-expanded={notesOpen} aria-label={tn('panel.toggleOf', { name: vendor.name })}>
                  {tn('panel.title')}
                </Button>
              )}
            </div>
          </TableCell>
        )}
      </TableRow>
      {confirmOpen && (
        <PartyBalanceConfirmationDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          partyId={vendor.id}
          partyName={vendor.name}
          defaultAccountCode="331"
        />
      )}
      {editing && (
        <TableRow>
          <TableCell colSpan={6} className="py-3">
            <EditParty party={vendor} ns="vendors" onDone={() => setEditing(false)} />
            {canManage && (
              <div className="mt-4 border-t pt-3">
                <MergeParty party={vendor} others={others} ns="vendors" />
              </div>
            )}
          </TableCell>
        </TableRow>
      )}
      {bankOpen && canManage && (
        <TableRow>
          <TableCell colSpan={6} className="py-3">
            <SupplierBankPanel partyId={vendor.id} canErase={isOwner} />
          </TableCell>
        </TableRow>
      )}
      {notesOpen && (
        <TableRow>
          <TableCell colSpan={6} className="py-3">
            <RecordNotesPanel slug={slug} target={{ targetType: 'kernel.party', targetId: vendor.id }} headingId={`notes-${vendor.id}`} label={tn('panel.toggleOf', { name: vendor.name })} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function VendorsPage() {
  const entity = useChosenEntity();
  const prevEntityRef = useRef(entity.legalEntityId);
  useEffect(() => {
    if (prevEntityRef.current !== entity.legalEntityId) {
      prevEntityRef.current = entity.legalEntityId;
      void queryClient.resetQueries?.({ queryKey: orpc.parties.vendors.key() });
    }
  }, [entity.legalEntityId]);
  return <VendorsPageBody key={entity.legalEntityId ?? ''} legalEntityId={entity.legalEntityId} />;
}

function VendorsPageBody({ legalEntityId }: { legalEntityId: string | undefined }) {
  const t = useTranslations('vendors');
  // ?q= from a link (a party found by the command palette, #673) starts the filter.
  const search: { q?: string } = useSearch({ strict: false });
  const [q, setQ] = useState(search.q ?? '');
  useEffect(() => {
    setQ(search.q ?? '');
  }, [search.q]);
  const { slug } = useParams({ strict: false }) as { slug: string };
  const term = useDeferredValue(q.trim().slice(0, 100));
  const vendors = useInfiniteQuery({
    ...orpc.parties.vendors.infiniteOptions({
      input: (after: VendorCursor | undefined) => ({ ...(term ? { q: term } : {}), ...(after ? { after } : {}) }),
      initialPageParam: undefined as VendorCursor | undefined,
      getNextPageParam: nextVendorCursor,
      placeholderData: keepPreviousData,
    }),
  });
  const rows = useMemo(() => vendors.data?.pages.flatMap((p) => p.items) ?? [], [vendors.data]);
  // Retain loaded vendor names across search filtering and pagination so SupplierPaymentsPanel never drops known names (#10782).
  // VendorsPage keys VendorsPageBody by legalEntityId, so this lookup resets cleanly on legal entity switch.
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
  const accounts = useQuery(orpc.accounts.list.queryOptions());
  const org = useQuery(orpc.org.get.queryOptions());
  const canManage = org.data?.role === 'owner' || org.data?.role === 'admin';
  const canEdit = canManage || org.data?.role === 'member';
  const isOwner = org.data?.role === 'owner';
  return (
    <PageCanvas>
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      {canEdit && <DuplicateHints canManage={canManage} />}
      {canManage && <SupplierPayablePanel slug={slug} />}
      {canManage && <SupplierPaymentsPanel names={supplierNames} legalEntityId={legalEntityId} />}
      <div className="mb-4 max-w-sm">
        <Input type="search" placeholder={t('search')} aria-label={t('search')} value={q} maxLength={100} onChange={(e) => setQ(e.target.value)} />
      </div>
      {vendors.isPending ? (
        <TableSkeleton columns={4} />
      ) : vendors.error && rows.length === 0 ? (
        <LoadError error={vendors.error} refetch={vendors.refetch} isFetching={vendors.isFetching} />
      ) : rows.length === 0 ? (
        term ? (
          <Empty title={t('noMatch')} />
        ) : (
          <Empty
            title={t('empty')}
            hint={t('emptyHint')}
            action={
              <Link to="/$slug/inbox" params={{ slug }} className={buttonVariants({ variant: 'outline' })}>
                {t('openInbox')}
              </Link>
            }
          />
        )
      ) : (
        <>
          <DataTable
            head={[t('columns.name'), t('columns.taxCode'), t('columns.address'), t('columns.documents'), t('columns.defaultAccount'), ...(canEdit ? [''] : [])]}
            stacked
          >
            {rows.map((v) => (
              <VendorRow key={v.id} vendor={v} others={rows} accounts={accounts.data ?? []} canManage={canManage} canEdit={canEdit} isOwner={isOwner} />
            ))}
          </DataTable>
          {vendors.error && (
            <div className="mt-3">
              <LoadError error={vendors.error} refetch={vendors.refetch} isFetching={vendors.isFetching} />
            </div>
          )}
          {vendors.hasNextPage && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted-foreground" role="status" data-testid="vendors-more-status">
                {t('more', { count: rows.length })}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                loading={vendors.isFetchingNextPage}
                disabled={vendors.isFetchingNextPage}
                onClick={() => void vendors.fetchNextPage()}
                data-testid="vendors-load-more"
              >
                {t('loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
    </PageCanvas>
  );
}
