// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances (tạm ứng, account 141) still open per person (#6916, slice 1), on the Kế toán Tổng quan of a company: who holds how much, since when and for how many days, read from the books (finance.advance.list). The
// days are only a number to show: Circular 133/2016/TT-BTC Art. 21 sets no day count, so there is no threshold and no warning. "Hoàn ứng" opens the general journal voucher (the person adds the expense lines) or a cash
// receipt (the money handed back) pre-filled and dated today; both are proposals a person approves, nothing is posted here. Every role reads; owners, admins and members start a voucher. A household has no staff advances,
// so the screen does not mount this card for one.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { AdvanceSettleCandidate, StaffAdvance, StaffAdvances } from '@ludy/kernel-contract';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { AdvanceSettlePanel } from '../components/advance-settle-panel.tsx';
import { DataTable, LoadError } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { settleByCash, settleByJournal, settleByPurchaseDocuments } from '../lib/staff-advances.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { JournalVoucherFormPanel } from './journal-voucher.tsx';
import { VoucherFormPanel } from './vouchers.tsx';

// The persons with something open, and the two lines that are not persons (a balance naming nobody, persons the company owes).
export function StaffAdvancesTable({
  data,
  canSettle,
  onJournal,
  onCash,
  onPropose,
}: {
  data: StaffAdvances;
  canSettle: boolean;
  onJournal: (person: StaffAdvance) => void;
  onCash: (person: StaffAdvance) => void;
  onPropose?: ((person: StaffAdvance) => void) | undefined;
}) {
  const t = useTranslations('financeOverview.staffAdvances');
  const f = useFormat();
  const head = [t('colPerson'), t('colBalance'), t('colSince'), ...(canSettle ? [t('colSettle')] : [])];
  return (
    <>
      {data.persons.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="staff-advances-empty">
          {t('empty')}
        </p>
      ) : (
        <DataTable head={head} stacked>
          {data.persons.map((p) => (
            <TableRow key={p.partyId} data-testid="staff-advances-row">
              <TableCell className="font-medium" data-label={t('colPerson')}>
                {p.name}
              </TableCell>
              <TableCell className="tabular-nums" data-label={t('colBalance')}>
                {f.money(p.balance)}
              </TableCell>
              <TableCell className="tabular-nums text-muted-foreground" data-label={t('colSince')}>
                {p.oldestDate === null || p.daysOpen === null ? t('sinceUnknown') : t('since', { date: f.date(p.oldestDate), days: String(p.daysOpen) })}
              </TableCell>
              {canSettle && (
                <TableCell data-label={t('colSettle')}>
                  <div className="flex flex-wrap gap-2">
                    {onPropose && (
                      <Button variant="outline" size="sm" className="min-h-11 md:min-h-0" aria-label={t('proposeDocumentsFor', { name: p.name })} onClick={() => onPropose(p)} data-testid="staff-advances-propose-docs">
                        {t('proposeDocuments')}
                      </Button>
                    )}
                    <Button variant="outline" size="sm" className="min-h-11 md:min-h-0" aria-label={t('settleJournalFor', { name: p.name })} onClick={() => onJournal(p)} data-testid="staff-advances-settle-journal">
                      {t('settleJournal')}
                    </Button>
                    <Button variant="outline" size="sm" className="min-h-11 md:min-h-0" aria-label={t('settleCashFor', { name: p.name })} onClick={() => onCash(p)} data-testid="staff-advances-settle-cash">
                      {t('settleCash')}
                    </Button>
                  </div>
                </TableCell>
              )}
            </TableRow>
          ))}
        </DataTable>
      )}
      {data.persons.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="staff-advances-total">
          {t('total', { amount: f.money(data.total) })}
        </p>
      )}
      {data.unnamed !== '0' && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="staff-advances-unnamed">
          {t('unnamed', { amount: f.money(data.unnamed) })}
        </p>
      )}
      {data.overSettled.count > 0 && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="staff-advances-over-settled">
          {t('overSettled', { count: data.overSettled.count, amount: f.money(data.overSettled.total) })}
        </p>
      )}
      {data.truncated && (
        <p className="mt-2 text-xs text-warning" data-testid="staff-advances-truncated">
          {t('truncated')}
        </p>
      )}
    </>
  );
}

export function StaffAdvancesCard({ slug, legalEntityId, ready }: { slug: string; legalEntityId?: string | undefined; ready: boolean }) {
  const t = useTranslations('financeOverview.staffAdvances');
  const read = useQuery({ ...orpc.financeStaffAdvances.get.queryOptions({ input: legalEntityId ? { legalEntityId } : {} }), enabled: ready });
  const org = useQuery(orpc.org.get.queryOptions());
  // The form or candidate panel a "Hoàn ứng" opened, and the person it is for; the key makes each start a fresh form.
  const [settling, setSettling] = useState<
    | { kind: 'journal'; person: StaffAdvance; documents?: AdvanceSettleCandidate[] }
    | { kind: 'cash'; person: StaffAdvance }
    | { kind: 'propose'; person: StaffAdvance }
    | null
  >(null);
  const data = read.data;
  const canSettle = canEnterVoucher(org.data?.role);
  return (
    <section aria-labelledby="overview-staff-advances" className="mt-8" data-testid="staff-advances">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="overview-staff-advances" className="text-sm font-semibold">
            {t('title')}
          </h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <Link
          to="/$slug/accounting/advances"
          params={{ slug }}
          className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 md:min-h-0' })}
          data-testid="staff-advances-open-workspace"
        >
          {t('openWorkspace')}
        </Link>
      </div>
      <Card className="mt-3 block p-4">
        {read.isError ? (
          <LoadError error={read.error} refetch={read.refetch} isFetching={read.isFetching} />
        ) : !data ? (
          <p className="text-sm text-muted-foreground" role="status" aria-busy="true">
            {t('loading')}
          </p>
        ) : (
          <StaffAdvancesTable
            data={data}
            canSettle={canSettle}
            onPropose={(person) => setSettling({ kind: 'propose', person })}
            onJournal={(person) => setSettling({ kind: 'journal', person })}
            onCash={(person) => setSettling({ kind: 'cash', person })}
          />
        )}
      </Card>
      {settling?.kind === 'propose' && (
        <AdvanceSettlePanel
          key={`propose-${settling.person.partyId}`}
          person={settling.person}
          legalEntityId={legalEntityId}
          onApprove={(documents) => setSettling({ kind: 'journal', person: settling.person, documents })}
          onClose={() => setSettling(null)}
        />
      )}
      {settling?.kind === 'journal' && (
        <JournalVoucherFormPanel
          key={`journal-${settling.person.partyId}-${settling.documents?.map((d) => d.documentId).join(',') ?? 'blank'}`}
          slug={slug}
          onClose={() => setSettling(null)}
          copyFrom={
            settling.documents && settling.documents.length > 0
              ? settleByPurchaseDocuments(settling.person, settling.documents, t('settleDescription', { name: settling.person.name }), t('settleBatchNote'))
              : settleByJournal(settling.person, t('settleDescription', { name: settling.person.name }), t('settleNote'))
          }
        />
      )}
      {settling?.kind === 'cash' && (
        <VoucherFormPanel key={`cash-${settling.person.partyId}`} slug={slug} onClose={() => setSettling(null)} copy={settleByCash(settling.person, t('settleCashDescription', { name: settling.person.name }), t('settleNote'))} />
      )}
    </section>
  );
}
