// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances (account 141 under VN TT133/TT99, account 1130 under Global regimes) still open per person (#6916, #12693), on the Accounting Overview of a company:
// who holds how much, since when and for how many days, read from the books (finance.advance.list). Settlement actions open the general journal voucher or a cash receipt
// pre-filled with the active regime's canonical accounts (141/331 or 1130/2000) and exact book-currency decimals; both are proposals a person approves, nothing is posted here.
// Enforces fail-closed orgMatchesSlug, [slug, legalEntityId] state reset, formula-safe CSV export, and 100% AI-off deterministic operation.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  isGlobalPack,
  isInternationalRegime,
  type AccountingRegime,
  type AdvanceSettleCandidate,
  type StaffAdvance,
  type StaffAdvances,
} from '@ludy/kernel-contract';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { AdvanceSettlePanel } from '../components/advance-settle-panel.tsx';
import { DataTable, LoadError, TableSkeleton } from '../components/ui.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import {
  ADVANCE_ACCOUNT,
  advanceAccountFor,
  buildStaffAdvancesCsv,
  downloadStaffAdvancesCsv,
  payableAccountFor,
  settleByCash,
  settleByJournal,
  settleByPurchaseDocuments,
  staffAdvancesCsvFilename,
} from '../lib/staff-advances.ts';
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
  isGlobalOrg = false,
  bookCurrency,
  advanceAccount = ADVANCE_ACCOUNT,
}: {
  data: StaffAdvances;
  canSettle: boolean;
  onJournal: (person: StaffAdvance) => void;
  onCash: (person: StaffAdvance) => void;
  onPropose?: ((person: StaffAdvance) => void) | undefined;
  isGlobalOrg?: boolean | undefined;
  bookCurrency?: string | undefined;
  advanceAccount?: string | undefined;
}) {
  const t = useTranslations('financeOverview.staffAdvances');
  const f = useFormat();
  const formatMoney = (value: string) => (bookCurrency ? f.money(value, bookCurrency) : f.money(value));
  const head = [t('colPerson'), t('colBalance'), t('colSince'), ...(canSettle ? [t('colSettle')] : [])];
  return (
    <>
      {data.persons.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="staff-advances-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="accounting-table-region accounting-stacked-cv">
          <DataTable head={head} stacked>
            {data.persons.map((p) => (
              <TableRow key={p.partyId} data-testid="staff-advances-row">
                <TableCell className="font-medium" data-label={t('colPerson')}>
                  {p.name}
                </TableCell>
                <TableCell className="tabular-nums" data-label={t('colBalance')}>
                  {formatMoney(p.balance)}
                </TableCell>
                <TableCell className="tabular-nums text-muted-foreground" data-label={t('colSince')}>
                  {p.oldestDate === null || p.daysOpen === null ? t('sinceUnknown') : t('since', { date: f.date(p.oldestDate), days: String(p.daysOpen) })}
                </TableCell>
                {canSettle && (
                  <TableCell data-label={t('colSettle')}>
                    <div className="flex flex-wrap gap-2">
                      {onPropose && (
                        <Button variant="outline" size="sm" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('proposeDocumentsFor', { name: p.name })} onClick={() => onPropose(p)} data-testid="staff-advances-propose-docs">
                          {t('proposeDocuments')}
                        </Button>
                      )}
                      <Button variant="outline" size="sm" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('settleJournalFor', { name: p.name })} onClick={() => onJournal(p)} data-testid="staff-advances-settle-journal">
                        {t('settleJournal')}
                      </Button>
                      <Button variant="outline" size="sm" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('settleCashFor', { name: p.name })} onClick={() => onCash(p)} data-testid="staff-advances-settle-cash">
                        {t('settleCash')}
                      </Button>
                    </div>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}
      {data.persons.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="staff-advances-total">
          {t('total', { amount: formatMoney(data.total) })}
        </p>
      )}
      {!isZeroAmount(data.unnamed) && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="staff-advances-unnamed">
          {isGlobalOrg
            ? t('global.unnamed', { account: advanceAccount, amount: formatMoney(data.unnamed) })
            : t('unnamed', { amount: formatMoney(data.unnamed) })}
        </p>
      )}
      {data.overSettled.count > 0 && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="staff-advances-over-settled">
          {t('overSettled', { count: data.overSettled.count, amount: formatMoney(data.overSettled.total) })}
        </p>
      )}
      {data.truncated && (
        <p className="accounting-panel-reveal mt-2 text-xs text-warning" data-testid="staff-advances-truncated">
          {t('truncated')}
        </p>
      )}
    </>
  );
}

export function StaffAdvancesCard({ slug, legalEntityId, ready }: { slug: string; legalEntityId?: string | undefined; ready: boolean }) {
  const t = useTranslations('financeOverview.staffAdvances');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const activeSlug = slug || params?.slug || '';

  // The form or candidate panel a settlement action opened, and the person it is for; reset immediately on [slug, legalEntityId] change.
  const [settling, setSettling] = useState<
    | { kind: 'journal'; person: StaffAdvance; documents?: AdvanceSettleCandidate[] }
    | { kind: 'cash'; person: StaffAdvance }
    | { kind: 'propose'; person: StaffAdvance }
    | null
  >(null);
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug: activeSlug, legalEntityId }));
  if (seenScope.slug !== activeSlug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug: activeSlug, legalEntityId });
    setSettling(null);
    setExportedCount(null);
  }

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's Global pack, book currency, rows, settlement drafts, or CSV exports across a tenant switch.
  const orgMatchesSlug = Boolean(activeSlug) && org.data?.slug === activeSlug;
  const books = useQuery({
    ...orpc.booksRegime.effective.queryOptions({ input: legalEntityId ? { legalEntityId } : {} }),
    enabled: ready && orgMatchesSlug,
    retry: false,
  });
  const read = useQuery({
    ...orpc.financeStaffAdvances.get.queryOptions({ input: legalEntityId ? { legalEntityId } : {} }),
    enabled: ready && orgMatchesSlug,
  });

  const needsBooksRegime = orgMatchesSlug && isGlobalPack(org.data);
  const booksReady = !needsBooksRegime || Boolean(books.data);
  const scopedData = ready && orgMatchesSlug && booksReady ? read.data : undefined;
  const effectiveRegime: AccountingRegime | undefined =
    ready && orgMatchesSlug ? books.data?.regime : undefined;
  const isGlobalOrg =
    ready && orgMatchesSlug && books.data !== undefined && isInternationalRegime(books.data.regime);
  const bookCurrency = orgMatchesSlug ? normalizeOrgCurrency(org.data?.baseCurrency ?? orgCurrency) : 'VND';
  const advanceAccount = advanceAccountFor(effectiveRegime);
  const payableAccount = payableAccountFor(effectiveRegime);
  const accountOptions = { regime: effectiveRegime, currency: bookCurrency };
  const canSettle = ready && orgMatchesSlug && booksReady && canEnterVoucher(org.data?.role);
  const loadError = ready
    ? org.isError
      ? org
      : orgMatchesSlug
        ? read.isError
          ? read
          : needsBooksRegime && books.isError
            ? books
            : null
        : null
    : null;

  function handleExportCsv() {
    if (!ready || !orgMatchesSlug || !booksReady || !scopedData || scopedData.persons.length === 0) return;
    const csv = buildStaffAdvancesCsv(scopedData, {
      currency: bookCurrency,
      accountCode: advanceAccount,
      labels: {
        headers: {
          asOf: t('global.csvHeaders.asOf'),
          account: t('global.csvHeaders.account'),
          person: t('global.csvHeaders.person'),
          currency: t('global.csvHeaders.currency'),
          balance: t('global.csvHeaders.balance'),
          oldestDate: t('global.csvHeaders.oldestDate'),
          daysOpen: t('global.csvHeaders.daysOpen'),
          status: t('global.csvHeaders.status'),
        },
        statusOpen: t('global.csvStatusOpen'),
        statusOverdue: t('global.csvStatusOverdue'),
      },
    });
    const filename = staffAdvancesCsvFilename({
      orgSlug: activeSlug,
      asOf: scopedData.asOf,
      partial: scopedData.truncated,
    });
    if (downloadStaffAdvancesCsv(filename, csv)) {
      setExportedCount(scopedData.persons.length);
    }
  }

  const csvDisabled = !ready || !orgMatchesSlug || !booksReady || !scopedData || scopedData.persons.length === 0;
  const isTruncated = Boolean(scopedData?.truncated);
  const csvButtonLabel = isTruncated ? t('global.exportCsvPartial') : t('global.exportCsv');
  const csvButtonAria = isTruncated
    ? t('global.exportCsvPartialAria', { count: String(scopedData?.persons.length ?? 0) })
    : t('global.exportCsvAria', { count: String(scopedData?.persons.length ?? 0) });

  const liveStatusText = !ready || !orgMatchesSlug
    ? t('loading')
    : loadError
      ? ''
      : exportedCount !== null
        ? t('global.exportedCsvStatus', { count: String(exportedCount) })
        : scopedData
          ? `${t('title')}: ${f.number(scopedData.persons.length)}`
          : t('loading');

  return (
    <section aria-labelledby="overview-staff-advances" className="mt-8" data-testid="staff-advances">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="overview-staff-advances" className="text-sm font-semibold">
            {t('title')}
          </h2>
          <p className="mt-1 text-xs text-subtle-foreground" data-testid="staff-advances-subtitle">
            {isGlobalOrg ? t('global.subtitle', { account: advanceAccount }) : t('subtitle')}
          </p>
        </div>
        <Link
          to="/$slug/accounting/advances"
          params={{ slug }}
          className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring' })}
          data-testid="staff-advances-open-workspace"
        >
          {isGlobalOrg ? t('global.openWorkspace', { account: advanceAccount }) : t('openWorkspace')}
        </Link>
      </div>
      <Card className="mt-3 block p-4">
        <p className="sr-only" role="status" aria-live="polite" data-testid="staff-advances-live-status">
          {liveStatusText}
        </p>
        {loadError ? (
          <LoadError error={loadError.error} refetch={loadError.refetch} isFetching={loadError.isFetching} />
        ) : !scopedData ? (
          <div aria-busy="true" className="accounting-shimmer" data-testid="staff-advances-skeleton">
            <TableSkeleton columns={canSettle ? 4 : 3} rows={3} rowClassName="min-h-11 py-2" />
          </div>
        ) : (
          <div className="accounting-entry-reveal">
            <StaffAdvancesTable
              data={scopedData}
              canSettle={canSettle}
              isGlobalOrg={isGlobalOrg}
              bookCurrency={bookCurrency}
              advanceAccount={advanceAccount}
              onPropose={(person) => setSettling({ kind: 'propose', person })}
              onJournal={(person) => setSettling({ kind: 'journal', person })}
              onCash={(person) => setSettling({ kind: 'cash', person })}
            />
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                disabled={csvDisabled}
                aria-label={csvButtonAria}
                onClick={handleExportCsv}
                data-testid="staff-advances-export-csv"
              >
                {csvButtonLabel}
              </Button>
            </div>
          </div>
        )}
      </Card>
      {ready && orgMatchesSlug && booksReady && settling?.kind === 'propose' && (
        <div key={`propose-${activeSlug}-${legalEntityId ?? 'default'}-${effectiveRegime ?? 'vn'}-${settling.person.partyId}`} className="accounting-panel-reveal">
          <AdvanceSettlePanel
            person={settling.person}
            legalEntityId={legalEntityId}
            regime={effectiveRegime}
            bookCurrency={bookCurrency}
            isGlobalOrg={isGlobalOrg}
            onApprove={(documents) => setSettling({ kind: 'journal', person: settling.person, documents })}
            onClose={() => setSettling(null)}
          />
        </div>
      )}
      {ready && orgMatchesSlug && booksReady && settling?.kind === 'journal' && (
        <JournalVoucherFormPanel
          key={`journal-${activeSlug}-${legalEntityId ?? 'default'}-${effectiveRegime ?? 'vn'}-${settling.person.partyId}-${settling.documents?.map((d) => d.documentId).join(',') ?? 'blank'}`}
          slug={slug}
          onClose={() => setSettling(null)}
          copyFrom={
            settling.documents && settling.documents.length > 0
              ? settleByPurchaseDocuments(
                  settling.person,
                  settling.documents,
                  t('settleDescription', { name: settling.person.name }),
                  isGlobalOrg
                    ? t('global.settleBatchNote', { payable: payableAccount, advance: advanceAccount })
                    : t('settleBatchNote'),
                  accountOptions,
                )
              : settleByJournal(
                  settling.person,
                  t('settleDescription', { name: settling.person.name }),
                  t('settleNote'),
                  accountOptions,
                )
          }
        />
      )}
      {ready && orgMatchesSlug && booksReady && settling?.kind === 'cash' && (
        <VoucherFormPanel
          key={`cash-${activeSlug}-${legalEntityId ?? 'default'}-${effectiveRegime ?? 'vn'}-${settling.person.partyId}`}
          slug={slug}
          onClose={() => setSettling(null)}
          copy={settleByCash(
            settling.person,
            t('settleCashDescription', { name: settling.person.name }),
            t('settleNote'),
            accountOptions,
          )}
        />
      )}
    </section>
  );
}
