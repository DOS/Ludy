// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect } from "react";
import type { JournalCopy } from "../lib/journal-voucher.ts";
import { JournalVoucherFormPanel } from "../routes/journal-voucher.tsx";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { Button } from "@ludy/ui/components/button";
import { Card } from "@ludy/ui/components/card";
import { orpc } from "../lib/api.ts";
import { toast } from "../lib/toast.ts";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@ludy/ui/components/dialog";
import { useLocale } from "use-intl";
import { formatMoney } from "../lib/format.ts";
import { useStreamLive } from "../lib/stream-hook.ts";

export function DebtOffsetAdvancePanel({ slug, legalEntityId, ready }: { slug: string; legalEntityId?: string; ready?: boolean }) {
  const t = useTranslations("commands");
  const locale = useLocale() as any;
  
  const [selectedDebtParty, setSelectedDebtParty] = useState<string | null>(null);
  const [voucherOpen, setVoucherOpen] = useState<{ copy: JournalCopy } | null>(null);

  const journalEvents = useStreamLive();
  const debtQuery = useQuery({ ...(orpc as any).financeDebtOffset.candidates.queryOptions({ input: { legalEntityId: legalEntityId! }, context: { slug } }), enabled: ready && legalEntityId !== undefined });

  useEffect(() => {
    if (journalEvents) debtQuery.refetch();
  }, [journalEvents]);

  const proposeMutation = useMutation({
    mutationFn: (amount: string) =>
      (orpc as any).financeDebtOffset.propose.mutate({ input: { partyId: selectedDebtParty!, legalEntityId, amount }, context: { slug } }),
    onSuccess: (_data) => {
      setVoucherOpen({ copy: { description: (_data as any).description, date: (_data as any).date, lines: (_data as any).lines.map((l: any) => ({ account: l.account, partyId: l.partyId || "", debit: l.debit, credit: l.credit })) } });
      setSelectedDebtParty(null);
    },
    onError: () => {
      toast("Lỗi lập đề xuất", "error");
    }
  });

  return (
    <Card className="p-4 flex flex-col gap-4">
      <h3 className="font-semibold text-base">Bù trừ công nợ</h3>
      {debtQuery.isError ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-destructive">Không thể tải danh sách công nợ. Vui lòng kiểm tra quyền truy cập.</p>
          <Button variant="outline" onClick={() => debtQuery.refetch()}>Thử lại</Button>
        </div>
      ) : debtQuery.isLoading ? (
        <div className="animate-pulse h-11 bg-muted rounded" />
      ) : (debtQuery.data as any)?.candidates?.length ? (
        <div className="flex flex-col gap-2">
          {(debtQuery.data as any).candidates.map((c: any) => (
            <div key={c.partyId} className="flex flex-wrap items-center justify-between gap-4 p-3 border rounded motion-safe:transition-colors hover:bg-muted/50 min-h-11">
              <div>
                <p className="font-medium">{c.partyName}</p>
                <p className="text-sm text-muted-foreground tabular-nums">
                  Nợ 131: {formatMoney(c.open131, locale)} | Có 331: {formatMoney(c.open331, locale)}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span className="tabular-nums font-medium text-success">Bù trừ: {formatMoney(c.offsetable, locale)}</span>
                <Button size="sm" onClick={() => setSelectedDebtParty(c.partyId)} className="min-h-11">
                  Đề xuất
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : debtQuery.data ? (
        <p className="text-sm text-muted-foreground">Không có công nợ cần bù trừ 131-331.</p>
      ) : null}

      <Dialog open={!!selectedDebtParty} onOpenChange={(o) => !o && setSelectedDebtParty(null)}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Lập đề xuất bù trừ</DialogTitle>
            <DialogDescription>Bút toán Nợ 331 / Có 131 sẽ được tạo để duyệt.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelectedDebtParty(null)}>Hủy</Button>
            <Button onClick={() => proposeMutation.mutate((debtQuery.data as any)?.candidates.find((c: any) => c.partyId === selectedDebtParty)?.offsetable || "0")}>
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

