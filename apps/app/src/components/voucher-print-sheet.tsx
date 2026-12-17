// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { DocumentIcon as Print } from '@ludy/ui/components/document-icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client } from '../lib/api.ts';
import { usePrintInLight } from '../lib/print.ts';
import type { FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';

export function VoucherPrintSheet({ id, label }: { id: string; label: string }) {
  const t = useTranslations('voucherPrint');
  const f = useFormat();
  usePrintInLight();
  const [data, setData] = useState<FinanceVoucherPrintPayloadResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      if (cleanupRef.current) window.removeEventListener('afterprint', cleanupRef.current);
      setData(null);
    };
  }, []);

  const handlePrint = async () => {
    setLoading(true);
    setError(null);
    try {
      const payload = await client.vouchers.printPayload({ id });
      setData(payload);
      setTimeout(() => {
        const cleanup = () => setData(null);
        cleanupRef.current = cleanup;
        window.addEventListener('afterprint', cleanup, { once: true });
        window.print();
      }, 50);
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Unknown error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <div className="flex flex-col gap-2 w-full">
        <Button type="button" variant="outline" className="min-h-11 tabular-nums w-full justify-start" onClick={() => void handlePrint()} disabled={loading}>
          <Print className="w-5 h-5 mr-2" />
          {label}
        </Button>
        {error && (
          <div role="alert" className="text-sm text-destructive flex items-center justify-between border border-destructive p-2 rounded">
            <span>{error}</span>
            <Button type="button" variant="ghost" size="sm" className="min-h-11" onClick={() => void handlePrint()}>{t('retry')}</Button>
          </div>
        )}
      </div>
      {data && createPortal(
        <div
          data-testid="voucher-print-sheet"
          className="voucher-print-sheet hidden print:block bg-white text-black p-8"
        >
          <div className="text-center mb-4">
            <h1 className="text-2xl font-bold text-black">{data.template}</h1>
            {data.draftWatermark && (
              <p className="text-red-700 font-bold text-lg border border-red-700 inline-block px-2 py-1 mt-2">
                {data.watermarkKind === 'reversed' ? t('reversed') : (data.watermarkKind === 'voided' ? t('voided') : t('draft'))}
              </p>
            )}
          </div>
          <div className="mb-4 text-sm text-black">
            <p><span className="font-medium">{t('company')}:</span> {data.companyName}</p>
            {data.companyTaxCode && <p><span className="font-medium">{t('taxCode')}:</span> {data.companyTaxCode}</p>}
            {data.companyAddress && <p><span className="font-medium">{t('address')}:</span> {data.companyAddress}</p>}
          </div>
          <div className="mb-4 text-sm text-center text-black">
            <p><span className="font-medium">{t('voucherNo')}:</span> {data.voucherCode}</p>
            <p><span className="font-medium">{t('date')}:</span> {f.date(data.voucherDate)}</p>
          </div>
          <div className="mb-4 text-sm text-black">
            {data.partyName && <p><span className="font-medium">{t('party')}:</span> {data.partyName}</p>}
            {data.partyAddress && <p><span className="font-medium">{t('address')}:</span> {data.partyAddress}</p>}
            {data.reason && <p><span className="font-medium">{t('reason')}:</span> {data.reason}</p>}
            <p><span className="font-medium">{t('amount')}:</span> <span className="tabular-nums">{f.money(data.totalAmount, data.currency)}</span></p>
            {data.amountInWords && <p><span className="font-medium">{t('inWords')}:</span> {data.amountInWords}</p>}
          </div>

          <Table container={{ className: 'print:overflow-visible' }} className="mb-8 border-collapse border border-neutral-400 w-full text-sm text-black">
            <TableHeader>
              <TableRow className="border-neutral-400">
                <TableHead className="text-center border border-neutral-400 p-2 text-black">{t('debit')}</TableHead>
                <TableHead className="text-center border border-neutral-400 p-2 text-black">{t('credit')}</TableHead>
                <TableHead className="text-right border border-neutral-400 p-2 text-black">{t('amount')}</TableHead>
                <TableHead className="text-center border border-neutral-400 p-2 text-black">{t('currency')}</TableHead>
                <TableHead className="border border-neutral-400 p-2 text-black">{t('memo')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.lines.map((l, i) => (
                <TableRow key={i} className="break-inside-avoid border-neutral-400">
                  <TableCell className="text-center font-mono border border-neutral-400 p-2 text-black">{l.debitAccount}</TableCell>
                  <TableCell className="text-center font-mono border border-neutral-400 p-2 text-black">{l.creditAccount}</TableCell>
                  <TableCell className="text-right tabular-nums border border-neutral-400 p-2 text-black">{f.money(l.amount, l.currency)}</TableCell>
                  <TableCell className="text-center border border-neutral-400 p-2 text-black">{l.currency}</TableCell>
                  <TableCell className="border border-neutral-400 p-2 text-black whitespace-normal break-words">{l.memo}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="flex justify-between mt-8 text-sm text-black break-inside-avoid">
            {data.signatures.map((sig, i) => (
              <div key={i} className="text-center">
                <p className="font-medium">{sig}</p>
                <p className="italic text-neutral-600">({t('sign')})</p>
                <div className="h-24" aria-hidden="true"></div>
              </div>
            ))}
          </div>
        </div>
      , document.body)}
    </>
  );
}
