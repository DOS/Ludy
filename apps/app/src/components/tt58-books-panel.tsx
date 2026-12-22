// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC simplified books panel S1-DNSN..S3b-DNSN (issue #8907, TT58-3; parent #8461).
// Renders a prominent Draft/Preview watermark (#61), book selector buttons limited to the entity's active
// (vat_method, cit_method) group, deterministic rows/totals with MoneyText, and 1-click streaming .xlsx download.
// Zero AI / Ly chat UI (#1210).
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import type { Tt58BookCode, Tt58BooksView } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { saveBase64File } from '../lib/save-file.ts';
import { DataTable, Empty, ErrorText, LoadError, MoneyText, TableSkeleton, TOTAL_RULE } from './ui.tsx';

const NUM = 'text-right font-mono tabular-nums';

export function Tt58BooksViewPanel({
  data,
  legalEntityId,
  onSelectBook,
}: {
  data: Tt58BooksView;
  legalEntityId?: string | undefined;
  onSelectBook?: ((code: Tt58BookCode) => void) | undefined;
}) {
  const t = useTranslations('tt58Books');
  const locale = useLocale();
  const f = useFormat();
  const selectedBook = data.selectedBook;
  const [page, setPage] = useState(1);
  const [prevDeps, setPrevDeps] = useState({ year: data.year, legalEntityId, selectedBook: selectedBook?.code });
  if (data.year !== prevDeps.year || legalEntityId !== prevDeps.legalEntityId || selectedBook?.code !== prevDeps.selectedBook) {
    setPage(1);
    setPrevDeps({ year: data.year, legalEntityId, selectedBook: selectedBook?.code });
  }

  const rowsPerPage = 50;
  const totalPages = selectedBook ? Math.ceil(selectedBook.rows.length / rowsPerPage) : 0;
  const pagedRows = selectedBook ? selectedBook.rows.slice((page - 1) * rowsPerPage, page * rowsPerPage) : [];

  const exportXlsx = useMutation({
    mutationFn: async () => {
      if (!selectedBook) return null;
      const res = await client.tt58.exportBookXlsx({
        year: data.year,
        period: data.period.period,
        book: selectedBook.code,
        ...(legalEntityId ? { legalEntityId } : {}),
      });
      saveBase64File({
        filename: res.filename,
        mimeType: res.mimeType,
        contentBase64: res.xlsxBase64,
      });
      return res;
    },
  });

  if (!data.active) return null;

  return (
    <section className="space-y-4" data-testid="tt58-books-panel" aria-labelledby="tt58-books-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 id="tt58-books-heading" className="text-base font-semibold text-foreground">
            {t('title')}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t('subtitle', {
              from: f.date(data.period.from),
              to: f.date(data.period.to),
            })}
          </p>
        </div>
        {selectedBook && (
          <Button
            className="min-h-11"
            loading={exportXlsx.isPending}
            variant="outline"
            data-testid="tt58-books-export-xlsx"
            onClick={() => exportXlsx.mutate()}
          >
            {t('exportXlsx', { code: selectedBook.code })}
          </Button>
        )}
      </div>

      <Alert
        className="border-warning/30 bg-warning/10 text-warning"
        role="note"
        data-testid="tt58-books-draft-watermark"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className="border-warning/40 text-warning">
            {t('draftBadge')}
          </Badge>
          {data.group !== null && (
            <Badge variant="secondary">{t('groupBadge', { group: String(data.group) })}</Badge>
          )}
        </div>
        <p className="mt-1.5 text-sm">{t('draftBanner')}</p>
      </Alert>

      {exportXlsx.error && <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>}

      <div
        role="tablist"
        aria-label={t('selectorLabel')}
        className="flex flex-wrap gap-2"
        data-testid="tt58-books-selector"
      >
        {data.applicableBooks.map((book) => {
          const isSelected = selectedBook?.code === book.code;
          return (
            <Button
              key={book.code}
              type="button"
              role="tab"
              aria-selected={isSelected}
              variant={isSelected ? 'default' : 'outline'}
              className="min-h-11"
              data-testid={`tt58-book-tab-${book.code}`}
              onClick={() => onSelectBook?.(book.code)}
            >
              {book.code}
            </Button>
          );
        })}
      </div>

      {selectedBook && (
        <Card className="space-y-4 border-border bg-card p-4" data-testid="tt58-book-detail">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {selectedBook.code} - {locale === 'en' ? selectedBook.titleEn : selectedBook.titleVi}
              </h3>
              <p className="text-xs text-muted-foreground">
                {t('accountsCovered', { accounts: selectedBook.accountPrefixes.join(', ') })}
              </p>
            </div>
            <span className="text-xs text-muted-foreground">
              {t('rowCount', { count: String(selectedBook.totals.rowCount) })}
            </span>
          </div>

          {selectedBook.rows.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <>
              {totalPages > 1 && (
                <div className="flex items-center justify-between pb-2">
                  <span className="text-sm text-muted-foreground">
                    {t('pageOf', { page: String(page), total: String(totalPages) })}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={page <= 1}
                      onClick={() => setPage(page - 1)}
                    >
                      {t('prevPage')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={page >= totalPages}
                      onClick={() => setPage(page + 1)}
                    >
                      {t('nextPage')}
                    </Button>
                  </div>
                </div>
              )}
              <DataTable scrollFade
              stickyFirstCol
              numeric={[4, 5, 6]}
              head={[
                t('columns.date'),
                t('columns.reference'),
                t('columns.description'),
                t('columns.account'),
                t('columns.debit'),
                t('columns.credit'),
                t('columns.net'),
              ]}
              foot={
                <TableRow className={`font-semibold ${TOTAL_RULE}`} data-testid="tt58-book-totals">
                  <TableCell colSpan={4} className="text-foreground">
                    {t('totalRow', { count: String(selectedBook.totals.rowCount) })}
                  </TableCell>
                  <TableCell className={NUM}>
                    <MoneyText>{f.money(selectedBook.totals.totalDebit, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell className={NUM}>
                    <MoneyText>{f.money(selectedBook.totals.totalCredit, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell className={NUM}>
                    <MoneyText>{f.money(selectedBook.totals.netTotal, 'VND')}</MoneyText>
                  </TableCell>
                </TableRow>
              }
            >
              {pagedRows.map((row, index) => (
                <TableRow key={`${row.entryId}-${row.accountCode}-${index}`}>
                  <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                    {f.date(row.entryDate)}
                  </TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                    {row.reference ?? ''}
                  </TableCell>
                  <TableCell className="text-foreground">{row.description}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{row.accountCode}</TableCell>
                  <TableCell className={NUM}>
                    <MoneyText>{f.money(row.debit, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell className={NUM}>
                    <MoneyText>{f.money(row.credit, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell className={NUM}>
                    <MoneyText>{f.money(row.netAmount, 'VND')}</MoneyText>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
            </>
          )}
        </Card>
      )}
    </section>
  );
}

export function Tt58BooksPanel({
  year,
  period,
  legalEntityId,
}: {
  year: number;
  period?: string | undefined;
  legalEntityId?: string | undefined;
}) {
  const [selectedBook, setSelectedBook] = useState<Tt58BookCode | undefined>(undefined);
  const [prevDeps, setPrevDeps] = useState({ year, legalEntityId });
  if (year !== prevDeps.year || legalEntityId !== prevDeps.legalEntityId) {
    setSelectedBook(undefined);
    setPrevDeps({ year, legalEntityId });
  }

  const query = useQuery({
    ...orpc.tt58.books.queryOptions({
      input: {
        year,
        ...(period ? { period } : {}),
        ...(selectedBook ? { book: selectedBook } : {}),
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: Number.isInteger(year) && year >= 2026,
  });

  if (query.error) {
    const err = query.error as any;
    const code = err?.code || err?.data?.code;
    if (code === 'TT58_BOOK_NOT_APPLICABLE' && selectedBook !== undefined) {
      setSelectedBook(undefined);
    }
  }

  if (query.isPending) return <TableSkeleton columns={7} />;
  if (query.error && (query.error as any)?.code !== 'TT58_BOOK_NOT_APPLICABLE' && (query.error as any)?.data?.code !== 'TT58_BOOK_NOT_APPLICABLE') return <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />;
  if (!query.data || !query.data.active) return null;

  return (
    <Tt58BooksViewPanel
      data={query.data}
      legalEntityId={legalEntityId}
      onSelectBook={(code) => setSelectedBook(code)}
    />
  );
}
