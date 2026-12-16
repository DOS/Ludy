// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from "react";
import type { JournalCopy } from "../lib/journal-voucher.ts";
import { JournalVoucherFormPanel } from "../routes/journal-voucher.tsx";
import { useQuery, useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { formatMoney } from '@ludy/l10n-vn';
import { orpc } from '../lib/api.ts';
import { useToast } from '@ludy/ui/components/use-toast';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@ludy/ui/components/dialog';

export function DebtOffsetAdvancePanel({ slug, legalEntityId }: { slug: string; legalEntityId?: string }) {
  const t = useTranslations('commands');
  const { toast } = useToast();
  const [selectedDebtParty, setSelectedDebtParty] = useState<string | null>(null);
  const [voucherOpen, setVoucherOpen] = useState<{ copy: JournalCopy } | null>(null);

  const debtQuery = useQuery(
    orpc.financeDebtOffset.candidates.queryOptions({ input: { legalEntityId }, context: { slug } })
  );

  const proposeMutation = useMutation({
    mutationFn: (amount: string) =>
      orpc.financeDebtOffset.propose.mutate({ input: { partyId: selectedDebtParty!, legalEntityId, amount }, context: { slug } }),
    onSuccess: (_data) => {
      setVoucherOpen({ copy: { description: _data.description, date: _data.date, lines: _data.lines.map(l => ({ account: l.account, partyId: l.partyId || "", debit: l.debit, credit: l.credit })) } });
      setSelectedDebtParty(null);
    },
    onError: () => {
      toast({ title: 'Lỗi lập đề xuất', variant: 'destructive' });
    }
  });

  return (
    <Card className="p-4 flex flex-col gap-4">
      <h3 className="font-semibold text-base">{t('financeDebtOffset')}</h3>
      {debtQuery.isLoading ? (
        <div className="animate-pulse h-11 bg-muted rounded" />
      ) : debtQuery.data?.candidates.length ? (
        <div className="flex flex-col gap-2">
          {debtQuery.data.candidates.map((c) => (
            <div key={c.partyId} className="flex flex-wrap items-center justify-between gap-4 p-3 border rounded motion-safe:transition-colors hover:bg-muted/50 min-h-11">
              <div>
                <p className="font-medium">{c.partyName}</p>
                <p className="text-sm text-muted-foreground tabular-nums">
                  Nợ 131: {formatMoney(c.open131)} | Có 331: {formatMoney(c.open331)}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span className="tabular-nums font-medium text-success">Bù trừ: {formatMoney(c.offsetable)}</span>
                <Button size="sm" onClick={() => setSelectedDebtParty(c.partyId)} className="min-h-11">
                  Đề xuất
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Không có công nợ cần bù trừ 131-331.</p>
      )}

      <Dialog open={!!selectedDebtParty} onOpenChange={(o) => !o && setSelectedDebtParty(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Lập đề xuất bù trừ</DialogTitle>
            <DialogDescription>Bút toán Nợ 331 / Có 131 sẽ được tạo để duyệt.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelectedDebtParty(null)}>Hủy</Button>
            <Button onClick={() => proposeMutation.mutate(debtQuery.data?.candidates.find((c) => c.partyId === selectedDebtParty)?.offsetable || '0')}>
              Lập phiếu kế toán
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
          {voucherOpen && (
        <JournalVoucherFormPanel
          slug={slug}
          onClose={() => setVoucherOpen(null)}
          copyFrom={voucherOpen.copy}
        />
      )}
    </Card>
  );
}
