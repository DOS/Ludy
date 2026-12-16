// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect, useRef } from 'react';
import { Button } from '@ludy/ui/components/button';
import { DocumentIcon as Print } from '@ludy/ui/components/document-icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { client } from '../lib/api.ts';
import type { FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';

export function VoucherPrintSheet({ id, label }: { id: string; label: string }) {
  const [data, setData] = useState<FinanceVoucherPrintPayloadResult | null>(null);
  const [loading, setLoading] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      if (cleanupRef.current) window.removeEventListener('afterprint', cleanupRef.current);
      setData(null);
    };
  }, []);

  const handlePrint = async () => {
    setLoading(true);
    try {
      const payload = await client.vouchers.printPayload({ id });
      setData(payload);
      setTimeout(() => {
        const cleanup = () => setData(null);
        cleanupRef.current = cleanup;
        window.addEventListener('afterprint', cleanup, { once: true });
        window.print();
      }, 50);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <Button variant="outline" className="min-h-11 tabular-nums w-full justify-start" onClick={() => void handlePrint()} disabled={loading}>
        <Print className="w-5 h-5 mr-2" />
        {label}
      </Button>
      {data && (
        <div className="hidden print:block fixed inset-0 bg-background z-[9999] p-8 text-foreground">
          <div className="text-center mb-4">
            <h1 className="text-2xl font-bold">{data.template}</h1>
            {data.draftWatermark && <p className="text-destructive font-bold uppercase text-lg border border-destructive inline-block px-2 py-1 mt-2">Bản nháp chưa ghi sổ</p>}
          </div>
          <div className="mb-4 text-sm">
            <p><span className="font-medium">Đơn vị:</span> {data.companyName}</p>
            {data.companyTaxCode && <p><span className="font-medium">Mã số thuế:</span> {data.companyTaxCode}</p>}
            {data.companyAddress && <p><span className="font-medium">Địa chỉ:</span> {data.companyAddress}</p>}
          </div>
          <div className="mb-4 text-sm">
            <p><span className="font-medium">Số chứng từ:</span> {data.voucherCode}</p>
            <p><span className="font-medium">Ngày lập:</span> {data.voucherDate}</p>
          </div>
          <div className="mb-4 text-sm">
            {data.partyName && <p><span className="font-medium">Đối tượng:</span> {data.partyName}</p>}
            {data.partyAddress && <p><span className="font-medium">Địa chỉ:</span> {data.partyAddress}</p>}
            {data.reason && <p><span className="font-medium">Lý do:</span> {data.reason}</p>}
            <p><span className="font-medium">Số tiền:</span> <span className="tabular-nums">{data.totalAmount}</span> {data.currency}</p>
            {data.amountInWords && <p><span className="font-medium">Bằng chữ:</span> {data.amountInWords}</p>}
          </div>
          
          <Table className="mb-8">
            <TableHeader>
              <TableRow>
                <TableHead className="text-center">Nợ</TableHead>
                <TableHead className="text-center">Có</TableHead>
                <TableHead className="text-right">Số tiền</TableHead>
                <TableHead className="text-center">Loại tiền</TableHead>
                <TableHead>Diễn giải</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.lines.map((l, i) => (
                <TableRow key={i}>
                  <TableCell className="text-center font-mono">{l.debitAccount}</TableCell>
                  <TableCell className="text-center font-mono">{l.creditAccount}</TableCell>
                  <TableCell className="text-right tabular-nums">{l.amount}</TableCell>
                  <TableCell className="text-center">{l.currency}</TableCell>
                  <TableCell>{l.memo}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="flex justify-between mt-8 text-sm">
            {data.signatures.map((sig, i) => (
              <div key={i} className="text-center">
                <p className="font-medium">{sig}</p>
                <p className="italic text-muted-foreground">(Ký, họ tên)</p>
                <div className="h-24" aria-hidden="true"></div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
