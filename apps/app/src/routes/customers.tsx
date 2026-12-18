// Customers (issue #670): the parties of the org's sales invoices (#313) and of its receivables, with each one's tax
// code, what it owes on 131 today and its latest invoice. The same edit actions as vendors (#887): owners, admins and
// members correct a customer's name and contact details; owners and admins merge duplicates and separate them. ?q=
// opens the screen on a search (a sale proposal and the receivables report link here with the customer's tax code).
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useDeferredValue, useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { Customer, CustomerCursor } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { PartnerVirtualAccountCard, isPaymentCollectionConfigured } from '../components/finance/virtual-account-panel.tsx';
import { PartyBalanceConfirmationDialog } from '../components/party-balance-confirmation-dialog.tsx';
import { EditParty, MergeParty, PartyDuplicates } from '../components/party-edit.tsx';
import { DataTable, Empty, LoadError, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { nextCustomerCursor } from '../lib/parties.ts';

const NUM = 'text-right tabular-nums';

function CustomerRow({
  customer,
  others,
  columns,
  canManage,
  canEdit,
  legalEntityId,
}: {
  customer: Customer;
  others: readonly Customer[];
  columns: number;
  canManage: boolean;
  canEdit: boolean;
  legalEntityId?: string | undefined;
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
        <TableCell data-label={t('columns.taxCode')} className="font-mono text-xs text-muted-foreground">{customer.taxCode ?? ''}</TableCell>
        <TableCell data-label={t('columns.invoices')} className={`${NUM} text-muted-foreground`}>{f.number(customer.invoiceCount)}</TableCell>
        <TableCell data-label={t('columns.lastInvoice')} className="text-muted-foreground tabular-nums">{customer.lastInvoiceDate ? f.date(customer.lastInvoiceDate) : t('noInvoice')}</TableCell>
        <TableCell data-label={t('columns.receivable')} className={`${NUM} font-medium text-foreground`}>{f.money(customer.receivable)}</TableCell>
        {canEdit && (
          <TableCell className="text-right">
            <div className="flex flex-wrap justify-end gap-1">
              {collectionAvailable && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  onClick={() => setVaOpen((o) => !o)}
                  aria-expanded={vaOpen}
                  aria-label={tva('toggleAria', { name: customer.name })}
                  data-testid={`customer-va-toggle-${customer.id}`}
                >
                  {tva('toggleButton')}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11"
                onClick={() => setConfirmOpen(true)}
                aria-label={tc('actionOf', { name: customer.name })}
              >
                {tc('action')}
              </Button>
              {!editing && (
                <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setEditing(true)} aria-label={t('editOf', { name: customer.name })}>
                  {t('edit')}
                </Button>
              )}
              {/* The party's notes (#1671), beside its other actions. */}
              {notesInstalled() && (
                <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setNotesOpen((o) => !o)} aria-expanded={notesOpen} aria-label={tn('panel.toggleOf', { name: customer.name })}>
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
          partyId={customer.id}
          partyName={customer.name}
          legalEntityId={legalEntityId}
          defaultAccountCode="131"
        />
      )}
      {editing && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <EditParty party={customer} ns="customers" onDone={() => setEditing(false)} />
            {canManage && (
              <div className="mt-4 border-t pt-3">
                <MergeParty party={customer} others={others} ns="customers" />
              </div>
            )}
          </TableCell>
        </TableRow>
      )}
      {collectionAvailable && vaOpen && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <PartnerVirtualAccountCard partyId={customer.id} partyName={customer.name} canEdit={canEdit} />
          </TableCell>
        </TableRow>
      )}
      {notesOpen && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            <RecordNotesPanel slug={slug} target={{ targetType: 'kernel.party', targetId: customer.id }} headingId={`notes-${customer.id}`} label={tn('panel.toggleOf', { name: customer.name })} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function CustomersPage() {
  const t = useTranslations('customers');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search: { q?: string } = useSearch({ strict: false });
  const [q, setQ] = useState(search.q ?? '');
  // A link followed while the screen is open (from the receivables report, the command palette) sets the search again.
  useEffect(() => {
    setQ(search.q ?? '');
  }, [search.q]);
  const term = useDeferredValue(q.trim());
  const org = useQuery(orpc.org.get.queryOptions());
  const canManage = org.data?.role === 'owner' || org.data?.role === 'admin';
  const canEdit = canManage || org.data?.role === 'member';
  // The customers of the entity chosen in the shell, with its own receivable (#1534).
  const entity = useChosenEntity();
  // A page at a time (the server sends at most CUSTOMER_PAGE_SIZE); Load more asks for the customers after the last.
  const customers = useInfiniteQuery({
    ...orpc.parties.customers.infiniteOptions({
      input: (after: CustomerCursor | undefined) => ({ ...(term ? { q: term } : {}), ...(after ? { after } : {}), legalEntityId: entity.legalEntityId }),
      initialPageParam: undefined as CustomerCursor | undefined,
      getNextPageParam: nextCustomerCursor,
      placeholderData: keepPreviousData,
    }),
    enabled: entity.ready,
  });
  const rows = customers.data?.pages.flatMap((p) => p.items) ?? [];
  const head = [t('columns.name'), t('columns.taxCode'), t('columns.invoices'), t('columns.lastInvoice'), t('columns.receivable'), ...(canEdit ? [''] : [])];

  return (
    <>
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      <div className="mb-4 max-w-sm">
        <Input type="search" placeholder={t('search')} aria-label={t('search')} maxLength={100} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {customers.isPending ? (
        <TableSkeleton columns={4} />
      ) : customers.error && rows.length === 0 ? (
        <LoadError error={customers.error} refetch={customers.refetch} isFetching={customers.isFetching} />
      ) : rows.length === 0 ? (
        <Empty title={term ? t('noMatch') : t('empty')} hint={term ? undefined : t('emptyHint')} />
      ) : (
        <>
          <DataTable head={head} numeric={[2, 4]} stacked>
            {rows.map((c) => (
              <CustomerRow key={c.id} customer={c} others={rows} columns={head.length} canManage={canManage} canEdit={canEdit} legalEntityId={entity.legalEntityId} />
            ))}
          </DataTable>
          {customers.error && (
            <div className="mt-3">
              <LoadError error={customers.error} refetch={customers.refetch} isFetching={customers.isFetching} />
            </div>
          )}
          {customers.hasNextPage && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted-foreground">{t('more', { count: rows.length })}</p>
              <Button variant="outline" size="sm" disabled={customers.isFetchingNextPage} onClick={() => void customers.fetchNextPage()}>
                {t('loadMore')}
              </Button>
            </div>
          )}
          <p className="mt-3 text-xs text-subtle-foreground">
            {t('receivableNote')}{' '}
            {/* Underlined: in a sentence a link is told apart by more than its color (WCAG 1.4.1, #1572). */}
            <Link to="/$slug/ledger" params={{ slug }} className="text-link underline">
              {t('toLedger')}
            </Link>
          </p>
        </>
      )}
    </>
  );
}
