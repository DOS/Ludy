// SPDX-License-Identifier: AGPL-3.0-only
// The print view of one posted cash voucher, a phiếu thu or a phiếu chi (#6814): Ludy's own layout, printed by the browser (the Print button opens its print dialog; "save as PDF" is the browser's own). No PDF service, no third-party
// host, no external font or image. It lists the business and its tax code, the voucher's number and date, who paid or was paid, the reason, the amount in figures and in words, the lines of the entry that posted it and the signature lines.
// The signature lines are in ONE list (lib/voucher-print.ts). A reversed voucher is marked with a diagonal watermark and a line saying when. There is no form number: the text of forms 01-TT and 02-TT is a question on #61.
// The screen's own controls (the link back and the Print button) are `print:hidden`, as is the shell around it. The title is not set in capitals (the app never sets Vietnamese labels in capitals).
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useScreenTitle } from '../lib/screen-title.ts';
import { VOUCHER_SIGNATURES, formatVoucherAmountInWords, isPrintableVoucherType, printedLines, voucherPrintState } from '../lib/voucher-print.ts';

// One labelled value of the paper. An empty value leaves a dotted line to write on.
function Row({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <dt className="shrink-0 text-muted-foreground">{label}:</dt>
      <dd className="min-w-0 flex-1 border-b border-dotted border-border pb-0.5 break-words">{children ?? ' '}</dd>
    </div>
  );
}

export function VoucherPrintPage() {
  const { slug, id } = useParams({ strict: false }) as { slug?: string; id?: string };
  const t = useTranslations('vouchers');
  const f = useFormat();
  const bookCurrency = useOrgCurrency();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const effectiveCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : bookCurrency;
  const voucher = useQuery({ ...orpc.vouchers.get.queryOptions({ input: { id: id ?? '' } }), enabled: Boolean(id) });
  const state = voucherPrintState(voucher.data);
  // The tab names the paper ("Phiếu thu PT00001"), which is also the file name the browser offers when the paper is saved as PDF; the vouchers' screen name stands while there is no paper to name.
  const named = voucher.data;
  useScreenTitle(named && isPrintableVoucherType(named.type) ? `${t(`types.${named.type}`)} ${named.code}` : t('title'));
  const entry = useQuery({ ...orpc.journal.get.queryOptions({ input: { id: voucher.data?.journalEntryId ?? '' } }), enabled: state === 'ready' });
  const entities = useQuery(orpc.legalEntities.list.queryOptions());

  const loading = voucher.isLoading || org.isLoading || (org.data !== undefined && !orgMatchesSlug) || (!org.error && !org.data);
  const v = voucher.data;
  const ready = !loading && !voucher.error && !org.error && Boolean(v) && state === 'ready' && Boolean(v && isPrintableVoucherType(v.type));
  const liveStatus = (
    <p className="sr-only" role="status" aria-live="polite" data-testid="voucher-print-live-status">
      {ready && v && isPrintableVoucherType(v.type) ? `${t(`types.${v.type}`)} ${v.code}` : ''}
    </p>
  );

  if (loading) {
    return (
      <>
        {liveStatus}
        <div aria-busy="true" className="accounting-shimmer" data-testid="voucher-print-skeleton">
          <RowsSkeleton />
        </div>
      </>
    );
  }
  if (voucher.error) {
    return (
      <>
        {liveStatus}
        <ErrorText>{errorMessage(voucher.error)}</ErrorText>
      </>
    );
  }
  if (org.error) {
    return (
      <>
        {liveStatus}
        <ErrorText>{errorMessage(org.error)}</ErrorText>
      </>
    );
  }
  const back = (
    <Link
      to="/$slug/vouchers"
      params={{ slug: slug ?? '' }}
      className="inline-flex min-h-11 items-center rounded-sm text-sm text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 print:hidden"
    >
      {t('print.back')}
    </Link>
  );
  if (!v || state !== 'ready' || !isPrintableVoucherType(v.type)) {
    const why = state === 'not_cash' ? 'print.notCash' : state === 'not_posted' ? 'print.notPosted' : 'print.notFound';
    return (
      <div className="accounting-panel-reveal space-y-3">
        {liveStatus}
        {back}
        <p role="status" aria-live="polite" className="text-sm text-muted-foreground" data-testid="voucher-print-unavailable">
          {t(why)}
        </p>
      </div>
    );
  }

  const receipt = v.type === 'cash_receipt';
  const entity = (entities.data ?? []).find((e) => e.id === v.legalEntityId);
  const lines = entry.data ? printedLines(entry.data) : [];
  const words = formatVoucherAmountInWords(v.amount, { currency: effectiveCurrency, isGlobal: isGlobalOrg });

  return (
    <div className="mx-auto max-w-3xl">
      {liveStatus}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 print:hidden">
        {back}
        <Button type="button" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => window.print()}>
          {t('print.button')}
        </Button>
      </div>
      <article
        aria-labelledby="voucher-print-title"
        data-testid="voucher-print"
        data-reversed={v.reversal ? 'true' : 'false'}
        className="accounting-entry-reveal relative overflow-hidden rounded-md border bg-card p-6 text-foreground sm:p-8 print:rounded-none print:border-0 print:p-0 print:transition-none"
      >
        {v.reversal && (
          <p
            data-testid="voucher-watermark"
            className="pointer-events-none absolute inset-0 flex -rotate-[30deg] select-none items-center justify-center text-6xl font-bold text-destructive/25 sm:text-8xl"
          >
            {t('print.reversedMark')}
          </p>
        )}
        <header className="relative flex flex-wrap items-start justify-between gap-4 text-sm">
          <div>
            <p className="font-medium" data-testid="voucher-print-unit">
              {entity?.name ?? ''}
            </p>
            {entity?.taxCode && (
              <p>
                {t('print.taxCode')}: {entity.taxCode}
              </p>
            )}
          </div>
          <div className="text-right">
            <p>
              {t('print.number')}: <span className="font-mono">{v.code}</span>
            </p>
            <p>{t('print.date', { date: f.date(v.date) })}</p>
          </div>
        </header>
        <h1 id="voucher-print-title" className="relative my-6 text-center text-2xl font-bold">
          {t(`types.${v.type}`)}
        </h1>
        {v.reversal && <p className="relative mb-4 text-center text-sm font-medium text-destructive">{t('print.reversedOn', { date: f.date(v.reversal.entryDate) })}</p>}
        <dl className="relative space-y-2 text-sm">
          <Row label={t(receipt ? 'form.personPayer' : 'form.personPayee')}>{v.personName}</Row>
          {v.party && (
            <Row label={t('print.party')}>
              {v.party.name}
              {v.party.taxCode ? ` · ${t('print.taxCode')} ${v.party.taxCode}` : ''}
            </Row>
          )}
          <Row label={t(receipt ? 'form.descriptionReceipt' : 'form.descriptionPayment')}>{v.description}</Row>
          <Row label={t('columns.account')}>{v.cashAccount}</Row>
          <Row label={t('columns.amount')}>
            <span className="font-semibold" data-testid="voucher-print-amount">
              {f.money(v.amount, effectiveCurrency)}
            </span>
          </Row>
          <Row label={t('print.inWords')}>
            <span data-testid="voucher-print-words">{words ?? '-'}</span>
          </Row>
        </dl>
        {lines.length > 0 && (
          <div className="accounting-table-region">
            <Table container={{ className: 'mt-6 print:overflow-visible' }} className="relative caption-top [&_td]:whitespace-normal">
              <TableCaption className="mt-0 mb-1 text-left font-medium text-foreground">{t('print.linesTitle')}</TableCaption>
              <TableHeader>
                <TableRow className="text-left text-muted-foreground hover:bg-transparent">
                  <TableHead scope="col" className="h-auto py-1 pr-2 pl-0 font-medium text-muted-foreground">
                    {t('print.account')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-2 py-1 text-right font-medium text-muted-foreground">
                    {t('print.debit')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto py-1 pr-0 pl-2 text-right font-medium text-muted-foreground">
                    {t('print.credit')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.map((l) => (
                  <TableRow key={l.lineNo}>
                    <TableCell className="py-1 pr-2 pl-0">{l.account}</TableCell>
                    <TableCell className="px-2 py-1 text-right tabular-nums">{l.debit ? f.money(l.debit, effectiveCurrency) : ''}</TableCell>
                    <TableCell className="py-1 pr-0 pl-2 text-right tabular-nums">{l.credit ? f.money(l.credit, effectiveCurrency) : ''}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <ul className="relative mt-10 flex flex-wrap gap-6 text-center text-sm print:flex-nowrap" data-testid="voucher-print-signatures">
          {VOUCHER_SIGNATURES[v.type].map((key) => (
            <li key={key} className="min-w-28 flex-1">
              <p className="font-medium">{t(`print.signatures.${key}`)}</p>
              <p className="text-xs text-muted-foreground">{t('print.signHint')}</p>
              <div className="h-20" aria-hidden="true" />
            </li>
          ))}
        </ul>
      </article>
    </div>
  );
}
