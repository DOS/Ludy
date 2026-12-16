// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { DocumentIcon as Print } from '@ludy/ui/components/document-icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { client } from '../lib/api.ts';
import type { FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';

export function VoucherPrintSheet({ id, label }: { id: string; label: string }) {
  const t = useTranslations('voucherPrint');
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

  const formatDate = (d: string) => {
    if (!d) return '';
    const parts = d.split('-');
    if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
    return d;
  };
  
  const formatMoney = (m: string) => new Intl.NumberFormat('vi-VN').format(Number(m));

  return (
    <>
      <div className="flex flex-col gap-2 w-full">
        <Button variant="outline" className="min-h-11 tabular-nums w-full justify-start" onClick={() => void handlePrint()} disabled={loading}>
          <Print className="w-5 h-5 mr-2" />
          {label}
        </Button>
        {error && (
          <div role="alert" className="text-sm text-destructive flex items-center justify-between border border-destructive p-2 rounded">
            <span>{error}</span>
            <Button variant="ghost" size="sm" onClick={() => void handlePrint()}>{t('voucherPrint.retry')}</Button>
          </div>
        )}
      </div>
      {data && createPortal(
        <div className="hidden print:block fixed inset-0 bg-background z-[9999] p-8 text-foreground">
          <style dangerouslySetInnerHTML={{ __html: `@media print { #root { display: none !important; } }` }} />
          <div className="text-center mb-4">
            <h1 className="text-2xl font-bold">{data.template}</h1>
            {data.draftWatermark && (
              <p className="text-destructive font-bold uppercase text-lg border border-destructive inline-block px-2 py-1 mt-2">
                {data.watermarkKind === 'reversed' ? t('voucherPrint.reversed') : (data.watermarkKind === 'voided' ? t('voucherPrint.voided') : t('voucherPrint.draft'))}
              </p>
            )}
          </div>
          <div className="mb-4 text-sm">
            <p><span className="font-medium">{t('voucherPrint.company')}:</span> {data.companyName}</p>
            {data.companyTaxCode && <p><span className="font-medium">{t('voucherPrint.taxCode')}:</span> {data.companyTaxCode}</p>}
            {data.companyAddress && <p><span className="font-medium">{t('voucherPrint.address')}:</span> {data.companyAddress}</p>}
          </div>
          <div className="mb-4 text-sm text-center">
            <p><span className="font-medium">{t('voucherPrint.voucherNo')}:</span> {data.voucherCode}</p>
            <p><span className="font-medium">{t('voucherPrint.date')}:</span> {formatDate(data.voucherDate)}</p>
          </div>
          <div className="mb-4 text-sm">
            {data.partyName && <p><span className="font-medium">{t('voucherPrint.party')}:</span> {data.partyName}</p>}
            {data.partyAddress && <p><span className="font-medium">{t('voucherPrint.address')}:</span> {data.partyAddress}</p>}
            {data.reason && <p><span className="font-medium">{t('voucherPrint.reason')}:</span> {data.reason}</p>}
            <p><span className="font-medium">{t('voucherPrint.amount')}:</span> <span className="tabular-nums">{formatMoney(data.totalAmount)}</span> {data.currency}</p>
            {data.amountInWords && <p><span className="font-medium">{t('voucherPrint.inWords')}:</span> {data.amountInWords}</p>}
          </div>
          
          <Table className="mb-8 border-collapse border border-border w-full text-sm">
            <TableHeader>
              <TableRow>
                <TableHead className="text-center border border-border p-2">{t('voucherPrint.debit')}</TableHead>
                <TableHead className="text-center border border-border p-2">{t('voucherPrint.credit')}</TableHead>
                <TableHead className="text-right border border-border p-2">{t('voucherPrint.amount')}</TableHead>
                <TableHead className="text-center border border-border p-2">{t('voucherPrint.currency')}</TableHead>
                <TableHead className="border border-border p-2">{t('voucherPrint.memo')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.lines.map((l, i) => (
                <TableRow key={i}>
                  <TableCell className="text-center font-mono border border-border p-2">{l.debitAccount}</TableCell>
                  <TableCell className="text-center font-mono border border-border p-2">{l.creditAccount}</TableCell>
                  <TableCell className="text-right tabular-nums border border-border p-2">{formatMoney(l.amount)}</TableCell>
                  <TableCell className="text-center border border-border p-2">{l.currency}</TableCell>
                  <TableCell className="border border-border p-2">{l.memo}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="flex justify-between mt-8 text-sm">
            {data.signatures.map((sig, i) => (
              <div key={i} className="text-center">
                <p className="font-medium">{sig}</p>
                <p className="italic text-muted-foreground">({t('voucherPrint.sign')})</p>
                <div className="h-24" aria-hidden="true"></div>
              </div>
            ))}
          </div>
        </div>
      , document.body)}
    </>
  );
}
