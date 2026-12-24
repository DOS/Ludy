// SPDX-License-Identifier: AGPL-3.0-only
// The overdue receivables by invoice, for the year-end review of doubtful debts (#6881), on the Kế toán Tổng quan of a company: the longer bands (under 6 months, 6 months to under 1 year, 1 to under 2 years, 2 to under 3
// years, 3 years or more) and each overdue invoice, read from the books (finance.receivable.review). A review aid: nothing is posted or provided for, the share per band is a reference (Circular 48/2019/TT-BTC Art. 6)
// that waits for the accountant (#61), and the card says so. Every role reads. A household has no such list, so the screen does not mount this card for one.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { RECEIVABLE_REVIEW_BANDS, type ReceivableReview } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, LoadError, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiFetch, errorMessage, getCurrentOrg, orpc } from '../lib/api.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';

// How many invoices are past their due date, over every band (the list itself may be cut short).
const overdueInvoices = (data: ReceivableReview): number => data.bands.filter((b) => b.band !== 'not_due').reduce((sum, b) => sum + b.count, 0);

// The bands and the overdue invoices of one read.
export function ReceivableReviewTable({ data }: { data: ReceivableReview }) {
  const t = useTranslations('financeOverview.receivableReview');
  const f = useFormat();
  const overdueCount = overdueInvoices(data);
  return (
    <>
      <p className="mb-3 text-xs text-warning" data-testid="receivable-review-caution">
        {t('caution')}
      </p>
      <div className="accounting-table-region accounting-stacked-cv">
        <DataTable head={[t('colBand'), t('colCount'), t('colAmount'), t('colReference')]} stacked>
          {RECEIVABLE_REVIEW_BANDS.map((band) => {
            const row = data.bands.find((b) => b.band === band);
            if (!row) return null;
            return (
              <TableRow key={band} data-testid={`receivable-review-band-${band}`}>
                <TableCell className="font-medium" data-label={t('colBand')}>
                  {t(`band.${band}`)}
                </TableCell>
                <TableCell className="tabular-nums" data-label={t('colCount')}>
                  {row.count}
                </TableCell>
                <TableCell className="tabular-nums" data-label={t('colAmount')}>
                  {f.money(row.amount)}
                </TableCell>
                <TableCell className="tabular-nums text-muted-foreground" data-label={t('colReference')}>
                  {row.referencePercent === null || row.referenceAmount === null ? t('noReference') : t('reference', { percent: row.referencePercent, amount: f.money(row.referenceAmount) })}
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      </div>
      <p className="mt-2 text-xs text-muted-foreground" data-testid="receivable-review-totals">
        {t('totals', { overdue: f.money(data.overdueTotal), reference: f.money(data.referenceTotal) })}
      </p>
      {data.undated !== '0' && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="receivable-review-undated">
          {t('undated', { amount: f.money(data.undated) })}
        </p>
      )}
      {overdueCount === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="receivable-review-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="mt-4">
          <h3 className="mb-1 text-xs font-semibold text-muted-foreground">{t('listTitle')}</h3>
          <div className="accounting-table-region accounting-stacked-cv">
            <DataTable head={[t('colCustomer'), t('colInvoice'), t('colDue'), t('colOverdue'), t('colAmount'), t('colBand')]} stacked>
              {data.invoices.map((i) => (
                <TableRow key={i.documentId} data-testid="receivable-review-row">
                  <TableCell className="font-medium" data-label={t('colCustomer')}>
                    {i.partyName}
                  </TableCell>
                  <TableCell data-label={t('colInvoice')}>{i.opening ? t('openingInvoiceName', { number: i.number }) : `${i.series} ${i.number}`.trim()}</TableCell>
                  <TableCell className="tabular-nums" data-label={t('colDue')}>
                    {f.date(i.dueDate)}
                  </TableCell>
                  <TableCell className="tabular-nums" data-label={t('colOverdue')}>
                    {t('overdueFor', { days: String(i.daysOverdue), months: String(i.monthsOverdue) })}
                  </TableCell>
                  <TableCell className="tabular-nums" data-label={t('colAmount')}>
                    {f.money(i.amountDue)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground" data-label={t('colBand')}>
                    {t(`band.${i.band}`)}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          </div>
        </div>
      )}
      {data.truncated && (
        <p className="mt-2 text-xs text-warning" data-testid="receivable-review-truncated">
          {t('truncated')}
        </p>
      )}
    </>
  );
}

export function ReceivableReviewCard({ legalEntityId, ready }: { legalEntityId?: string | undefined; ready: boolean }) {
  const t = useTranslations('financeOverview.receivableReview');
  const f = useFormat();
  const read = useQuery({ ...orpc.financeReceivableReview.get.queryOptions({ input: legalEntityId ? { legalEntityId } : {} }), enabled: ready });
  const data = read.data;
  // The whole list as an Excel file for the year-end working papers (#6894); it carries the same reference-only caution.
  const download = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/receivable-review.xlsx?${exportQuery({}, legalEntityId)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('exportFile', { org: getCurrentOrg() ?? 'org' });
      // Attached for the click and revoked a moment later: some browsers start the download asynchronously.
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 100);
    },
  });
  return (
    <section aria-labelledby="overview-receivable-review" className="mt-8" data-testid="receivable-review">
      <h2 id="overview-receivable-review" className="text-sm font-semibold">
        {t('title')}
      </h2>
      <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
      <Card className="mt-3 block p-4">
        {/* Always on the page, so a screen reader hears that the read is running and then how many invoices are overdue. */}
        <p className="sr-only" role="status" aria-live="polite" data-testid="receivable-review-live-status">
          {read.isError ? '' : data ? `${t('title')}: ${f.number(overdueInvoices(data))}` : t('loading')}
        </p>
        {read.isError ? (
          <LoadError error={read.error} refetch={read.refetch} isFetching={read.isFetching} />
        ) : !data ? (
          <div aria-busy="true" className="accounting-shimmer" data-testid="receivable-review-skeleton">
            <Skeleton className="mb-3 h-4 w-3/4" />
            <TableSkeleton columns={4} rows={RECEIVABLE_REVIEW_BANDS.length} rowClassName="min-h-11 py-2" />
            <Skeleton className="mt-2 h-3 w-1/2" />
          </div>
        ) : (
          <div className="accounting-entry-reveal">
            <ReceivableReviewTable data={data} />
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button variant="outline" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" loading={download.isPending} disabled={download.isPending || data.invoices.length === 0} onClick={() => download.mutate()} data-testid="receivable-review-export">
                {t('export')}
              </Button>
              {download.error && (
                <div className="accounting-panel-reveal">
                  <ErrorText>{errorMessage(download.error)}</ErrorText>
                </div>
              )}
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}
