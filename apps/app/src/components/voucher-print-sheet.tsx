// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { isGlobalPack, type FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { DocumentIcon as Print } from '@ludy/ui/components/document-icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { normalizeOrgCurrency, useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { usePrintInLight } from '../lib/print.ts';
import { ROUTE_PREFETCH_MIN_STALE_TIME_MS } from '../lib/route-prefetch.ts';
import { defaultVoucherPrintPayloadInput, normalizeVoucherUuid } from '../lib/vouchers-prefetch.ts';

export type VoucherPrintTitleKey = 'cashReceipt' | 'cashPayment' | 'bankTransfer' | 'goodsReceipt' | 'goodsIssue';

export const VOUCHER_TEMPLATE_TITLE_KEYS: Readonly<
  Record<FinanceVoucherPrintPayloadResult['template'], VoucherPrintTitleKey>
> = {
  '01-TT': 'cashReceipt',
  '02-TT': 'cashPayment',
  UNC: 'bankTransfer',
  '01-VT': 'goodsReceipt',
  '02-VT': 'goodsIssue',
};

export function VoucherPrintSheet({ id, label }: { id: string; label: string }) {
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const t = useTranslations('voucherPrint');
  const f = useFormat();
  const activeQueryClient = useQueryClient();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const orgBlocked = Boolean(slug) && !orgMatchesSlug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const fallbackCurrency =
    orgMatchesSlug && org.data?.baseCurrency ? normalizeOrgCurrency(org.data.baseCurrency) : 'VND';

  usePrintInLight();
  const [data, setData] = useState<FinanceVoucherPrintPayloadResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);
  const orgBlockedRef = useRef(orgBlocked);
  orgBlockedRef.current = orgBlocked;

  const clearPendingPrint = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (cleanupRef.current) {
      window.removeEventListener('afterprint', cleanupRef.current);
      cleanupRef.current = null;
    }
  };

  useEffect(() => {
    requestSeqRef.current += 1;
    clearPendingPrint();
    setData(null);
    setError(null);
    setLoading(false);
    return () => {
      requestSeqRef.current += 1;
      clearPendingPrint();
    };
  }, [slug, id, orgBlocked]);

  const handlePrint = async () => {
    if (orgBlocked) return;
    const seq = (requestSeqRef.current += 1);
    clearPendingPrint();
    setLoading(true);
    setError(null);
    try {
      const normalizedId = normalizeVoucherUuid(id);
      const input = normalizedId ? defaultVoucherPrintPayloadInput(normalizedId) : { id };
      const payload = await activeQueryClient.fetchQuery({
        ...orpc.vouchers.printPayload.queryOptions({ input }),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: false,
      });
      if (seq !== requestSeqRef.current || orgBlockedRef.current) return;
      setData(payload);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (seq !== requestSeqRef.current || orgBlockedRef.current) return;
        const cleanup = () => {
          cleanupRef.current = null;
          setData(null);
        };
        cleanupRef.current = cleanup;
        window.addEventListener('afterprint', cleanup, { once: true });
        window.print();
      }, 50);
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current) return;
      setError((err instanceof Error ? err.message : String(err)) || 'Unknown error');
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  };

  const sheetCurrency = data ? (data.currency.trim().toUpperCase() || fallbackCurrency) : fallbackCurrency;
  const heading = data ? (isGlobalOrg ? t(`titles.${VOUCHER_TEMPLATE_TITLE_KEYS[data.template]}`) : data.template) : '';

  return (
    <>
      <div className="flex flex-col gap-2 w-full">
        <Button
          type="button"
          variant="outline"
          data-testid="voucher-print-trigger"
          className="min-h-11 tabular-nums w-full justify-start"
          onClick={() => void handlePrint()}
          disabled={loading || orgBlocked}
        >
          <Print className="w-5 h-5 mr-2" aria-hidden="true" />
          {label}
        </Button>
        {error && (
          <div role="alert" className="text-sm text-destructive flex items-center justify-between border border-destructive p-2 rounded">
            <span>{error}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="voucher-print-retry"
              className="min-h-11"
              onClick={() => void handlePrint()}
              disabled={loading || orgBlocked}
            >
              {t('retry')}
            </Button>
          </div>
        )}
      </div>
      {data && !orgBlocked && createPortal(
        <div
          data-testid="voucher-print-sheet"
          className="voucher-print-sheet hidden print:block bg-background text-foreground p-8"
        >
          <div className="text-center mb-4">
            <h1 data-testid="voucher-print-heading" className="text-2xl font-bold">{heading}</h1>
            {data.draftWatermark && (
              <p className="text-destructive font-bold text-lg border border-destructive inline-block px-2 py-1 mt-2">
                {data.watermarkKind === 'reversed' ? t('reversed') : (data.watermarkKind === 'voided' ? t('voided') : t('draft'))}
              </p>
            )}
          </div>
          <div className="mb-4 text-sm">
            <p><span className="font-medium">{t('company')}:</span> {data.companyName}</p>
            {data.companyTaxCode && <p><span className="font-medium">{t('taxCode')}:</span> {data.companyTaxCode}</p>}
            {data.companyAddress && <p><span className="font-medium">{t('address')}:</span> {data.companyAddress}</p>}
          </div>
          <div className="mb-4 text-sm text-center">
            <p><span className="font-medium">{t('voucherNo')}:</span> {data.voucherCode}</p>
            <p><span className="font-medium">{t('date')}:</span> {f.date(data.voucherDate)}</p>
          </div>
          <div className="mb-4 text-sm">
            {data.partyName && <p><span className="font-medium">{t('party')}:</span> {data.partyName}</p>}
            {data.partyAddress && <p><span className="font-medium">{t('address')}:</span> {data.partyAddress}</p>}
            {data.reason && <p><span className="font-medium">{t('reason')}:</span> {data.reason}</p>}
            <p><span className="font-medium">{t('amount')}:</span> <span className="tabular-nums">{f.money(data.totalAmount, sheetCurrency)}</span></p>
            {data.amountInWords && <p><span className="font-medium">{t('inWords')}:</span> {data.amountInWords}</p>}
          </div>

          <Table container={{ className: 'print:overflow-visible' }} className="mb-8 border-collapse border border-border w-full text-sm">
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="text-center border border-border p-2">{t('debit')}</TableHead>
                <TableHead scope="col" className="text-center border border-border p-2">{t('credit')}</TableHead>
                <TableHead scope="col" className="text-right border border-border p-2">{t('amount')}</TableHead>
                <TableHead scope="col" className="text-center border border-border p-2">{t('currency')}</TableHead>
                <TableHead scope="col" className="border border-border p-2">{t('memo')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.lines.map((l, i) => {
                const lineCurrency = l.currency.trim().toUpperCase() || sheetCurrency;
                return (
                  <TableRow key={i} className="break-inside-avoid">
                    <TableCell className="text-center font-mono border border-border p-2">{l.debitAccount}</TableCell>
                    <TableCell className="text-center font-mono border border-border p-2">{l.creditAccount}</TableCell>
                    <TableCell className="text-right tabular-nums border border-border p-2">{f.money(l.amount, lineCurrency)}</TableCell>
                    <TableCell className="text-center border border-border p-2">{lineCurrency}</TableCell>
                    <TableCell className="border border-border p-2 whitespace-normal break-words">{l.memo}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          <div className="flex justify-between mt-8 text-sm break-inside-avoid">
            {data.signatures.map((sig, i) => (
              <div key={i} className="text-center">
                <p className="font-medium">{sig}</p>
                <p className="italic text-muted-foreground">({t('sign')})</p>
                <div className="h-24" aria-hidden="true"></div>
              </div>
            ))}
          </div>
        </div>
      , document.body)}
    </>
  );
}
